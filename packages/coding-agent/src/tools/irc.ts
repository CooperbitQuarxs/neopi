import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { IrcDeliveryReceipt, IrcOutgoingTranscript } from "@oh-my-pi/pi-tui/tools/irc";
import { renderPromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
import { IrcBus } from "../irc/bus";
import { IRC_EVERYONE, type IrcGroupRequest } from "../irc/groups";
import { executeSend } from "../irc/messaging";
import ircDescription from "../prompts/tools/irc.md" with { type: "text" };
import type { ToolSession } from ".";

const ircSchema = type({
	op: type.enumerated(
		"send",
		"broadcast",
		"create",
		"add",
		"remove",
		"leave",
		"groups",
		"members",
		"my_groups",
		"sessions",
		"keep",
	),
	"to?": type("string | string[]").describe(
		"send only: peer ID(s) for a direct message. Specify exactly one of to, group, or session",
	),
	"session?": type("string").describe(
		"send only: exact session ID from sessions discovery; sends to that session's primary agent",
	),
	"group?": type("string").describe(
		"Group name without a leading #. send (instead of to), create, add, remove, leave, members, keep; omit otherwise",
	),
	"message?": type("string").describe("Text for send or broadcast"),
	"members?": type("string[]").describe("Peer IDs for create, add, or remove only; omit otherwise"),
	"reason?": type("string").describe("keep only: why to keep a singleton group longer; omit otherwise"),
	"replyTo?": type("string").describe("Peer direct send only (not session): message ID being answered"),
	"progress?": type("boolean").describe(
		"Direct send only: true marks an interim progress note, not an answer; omit (or false) otherwise",
	),
});

type IrcParams = typeof ircSchema.infer;

interface IrcDetails {
	op: IrcParams["op"];
	receipts?: IrcDeliveryReceipt[];
	outgoing?: IrcOutgoingTranscript;
}

export class IrcTool implements AgentTool<typeof ircSchema, IrcDetails> {
	readonly name = "irc";
	readonly label = "IRC";
	readonly summary = "Message agents or authorized local sessions, or manage IRC groups";
	readonly parameters = ircSchema;
	readonly approval = "read";
	readonly loadMode = "essential";
	readonly concurrency = "exclusive";

	constructor(
		private readonly session: Pick<ToolSession, "cwd" | "agentRegistry" | "getAgentId" | "getSessionFile">,
	) {}

	get description(): string {
		return renderPromptAsset("tools/irc.md", ircDescription, {}, { cwd: this.session.cwd });
	}

	async execute(_toolCallId: string, params: IrcParams): Promise<AgentToolResult<IrcDetails>> {
		const { op, message } = params;
		const to = (typeof params.to === "string" ? params.to.trim() : params.to?.length) ? params.to : undefined;
		const group = params.group?.trim() || undefined;
		const sessionTarget = params.session;
		const members = params.members?.length ? params.members : undefined;
		const reason = params.reason?.trim() || undefined;
		const replyTo = params.replyTo?.trim() ? params.replyTo : undefined;
		const progress = params.progress === true || undefined;
		const result = (text: string, isError = false, receipts?: IrcDeliveryReceipt[]): AgentToolResult<IrcDetails> => ({
			content: [{ type: "text", text }],
			details: { op, receipts },
			isError,
		});
		const registry = this.session.agentRegistry;
		const senderId = this.session.getAgentId?.();
		if (!registry || !senderId) return result("IRC is unavailable in this session.", true);
		if (sessionTarget !== undefined && op !== "send") return result("session is only valid for send.", true);

		let request: IrcGroupRequest;
		switch (op) {
			case "sessions": {
				try {
					const peers = await IrcBus.global().listSessions(senderId);
					if (!peers.length) return result("No authorized live IRC sessions found.");
					return result(`Authorized live IRC sessions (exact IDs):\n${JSON.stringify(peers, null, 2)}`);
				} catch (error) {
					return result(error instanceof Error ? error.message : String(error), true);
				}
			}
			case "send": {
				if (!message?.trim()) return result("A non-empty message is required.", true);
				if (sessionTarget !== undefined) {
					if (to !== undefined || group !== undefined)
						return result("Specify exactly one of to, group, or session.", true);
					if (!sessionTarget.trim())
						return result("Specify an exact IRC session ID from sessions discovery.", true);
					if (replyTo !== undefined) return result("replyTo is not supported for session messages.", true);
					try {
						const { message: sent, receipt } = await IrcBus.global().sendToSession(
							senderId,
							sessionTarget,
							message,
							{
								progress,
							},
						);
						return {
							content: [
								{
									type: "text",
									text: `Delivered to session ${JSON.stringify(sessionTarget)} (${receipt.outcome}).`,
								},
							],
							details: {
								op,
								receipts: [receipt],
								outgoing: { from: senderId, to: [sent.to], remote: sent.remote },
							},
						};
					} catch (error) {
						const text = error instanceof Error ? error.message : String(error);
						return result(text, true, [{ to: sessionTarget, outcome: "failed", error: text }]);
					}
				}
				if ((group === undefined) === (to === undefined))
					return result("Specify either to or group, not both.", true);
				if (group !== undefined || to === "all") {
					if (replyTo !== undefined || progress !== undefined)
						return result("replyTo and progress apply only to direct messages.", true);
					request = { op, group: group ?? IRC_EVERYONE, message };
					break;
				}
				const targets = new Set((typeof to === "string" ? [to] : (to ?? [])).map(id => id.trim()));
				if (!targets.size || targets.has("") || targets.has("all"))
					return result("Use non-empty peer IDs for direct sends, or broadcast to everyone.", true);
				const deps = { registry, senderId, sessionFileHint: this.session.getSessionFile() };
				const sends = await Promise.all(
					[...targets].map(id => executeSend(deps, { to: id, message, replyTo, progress })),
				);
				const receipts = sends.flatMap(send => send.details?.receipts ?? []);
				const peerRecipients =
					registry.get(senderId)?.kind === "main"
						? receipts
								.filter(
									receipt => receipt.outcome !== "failed" && registry.get(receipt.to)?.kind !== "operator",
								)
								.map(receipt => receipt.to)
						: [];
				return {
					content: sends.flatMap(send => send.content),
					details: {
						op,
						receipts,
						...(peerRecipients.length > 0 ? { outgoing: { from: senderId, to: peerRecipients } } : {}),
					},
					isError: sends.every(send => send.isError === true),
				};
			}
			case "broadcast":
				if (!message?.trim()) return result("A non-empty message is required.", true);
				request = { op: "send", group: IRC_EVERYONE, message };
				break;
			case "create":
			case "add":
			case "remove":
				if (!group || !members) return result(`Specify a group and one or more members for ${op}.`, true);
				request = { op, group, members };
				break;
			case "leave":
			case "members":
				if (!group) return result(`Specify a group for ${op}.`, true);
				request = { op, group };
				break;
			case "keep":
				if (!group || !reason) return result("Specify a group and a reason to keep it.", true);
				request = { op, group, reason };
				break;
			case "groups":
			case "my_groups":
				request = { op };
				break;
		}
		const response = await IrcBus.global().group(senderId, request);
		return result(response.text, response.isError, response.receipts);
	}
}
