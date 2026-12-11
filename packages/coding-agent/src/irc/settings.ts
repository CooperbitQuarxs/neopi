/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 *
 * Every key here concerns the operator: what she sees and the id she takes part under.
 * Agent authorization (who may message or overhear whom) stays addressed-only and has
 * no settings.
 */
import { effect, register } from "../config/registry";
import type { AgentRef } from "../registry/agent-registry";
import { isLocalAgentSession } from "../session/agent-session-handle";
import { IRC_NOTIFICATION_LEVELS } from "./client-model";
import { DEFAULT_IRC_HISTORY_MAX_ENTRIES, setIrcHistoryMaxEntries, setIrcRelayToMainTranscript } from "./policy";

/** The operator's IRC id unless `irc.operator.handle` names another. */
export const DEFAULT_IRC_OPERATOR_HANDLE = "Operator";

export const cfgIrcOperatorHandle = register({
	id: "irc.operator.handle",
	type: "string",
	default: DEFAULT_IRC_OPERATOR_HANDLE,
	ui: {
		tab: "tasks",
		group: "Messaging",
		label: "IRC Operator Handle",
		description:
			"Your name for sending and receiving IRC messages. A taken name or all prevents registration. Restart NeoPi to apply changes; blank uses Operator.",
	},
});

export const cfgIrcViewerEnabled = register({
	id: "irc.operator.viewerEnabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Messaging",
		label: "IRC Client",
		description: "Allow opening the IRC client for this session",
	},
});

export const cfgIrcOperatorDirectMessages = register({
	id: "irc.operator.directMessages",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Messaging",
		label: "Receive IRC Direct Messages",
		description:
			"Allow direct IRC messages to you. Turning this off rejects delivery, but attempts can still appear in history. Room messages and broadcasts are unaffected.",
	},
});

export function ircOperatorDirectMessagesEnabled(root: AgentRef): boolean {
	const session = root.session;
	return session && isLocalAgentSession(session) && session.settings
		? cfgIrcOperatorDirectMessages.get(session.settings)
		: true;
}

export const cfgIrcOperatorNotifyDefault = register({
	id: "irc.operator.notifyDefault",
	type: "enum",
	values: IRC_NOTIFICATION_LEVELS,
	default: "mentions",
	ui: {
		tab: "tasks",
		group: "Messaging",
		label: "Default IRC Room Notifications",
		description:
			"Choose which room messages notify you: every message, mentions only, or never. Override this for a room in the IRC client. Opening IRC can jump to the newest notification.",
		options: [
			{ value: "all", label: "Every message" },
			{ value: "mentions", label: "Mentions only" },
			{ value: "none", label: "Never" },
		],
	},
});

export const cfgIrcRelayToMainTranscript = register({
	id: "irc.operator.relayToMainTranscript",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Messaging",
		label: "Announce Agent-to-Agent IRC",
		description:
			"Relay IRC to live voice, sounds and connected clients when the main agent isn’t a participant. Off leaves delivery, incoming operator DMs and Traffic unchanged.",
	},
});
effect(cfgIrcRelayToMainTranscript, setIrcRelayToMainTranscript);

export const cfgIrcHistoryMaxEntries = register({
	id: "irc.history.maxEntries",
	type: "number",
	default: DEFAULT_IRC_HISTORY_MAX_ENTRIES,
	ui: {
		tab: "tasks",
		group: "Messaging",
		label: "IRC History Size",
		description:
			"Limit recent IRC delivery records per session, including failed sends. Zero uses 1000. Older records can remain on disk until the IRC log is compacted.",
		options: [
			{ value: "200", label: "200" },
			{ value: "1000", label: "1000" },
			{ value: "5000", label: "5000" },
		],
	},
});
effect(cfgIrcHistoryMaxEntries, setIrcHistoryMaxEntries);
