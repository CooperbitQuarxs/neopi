import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { IrcDeliveryReceipt, IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { IrcBus } from "../../src/irc/bus";
import type { SessionIrcOrigin, SessionIrcPayload } from "../../src/irc/session-transport";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import { IrcBridge } from "../../src/session/irc-bridge";
import { SessionManager } from "../../src/session/session-manager";
import { IrcTool } from "../../src/tools/irc";

const peer = { sessionId: "remote-session", primaryId: "Main", title: "Peer workspace" };

function fixture(deliverIrcMessage?: (message: IrcMessage) => Promise<"injected" | "woken">) {
	const registry = new AgentRegistry();
	const bus = new IrcBus(registry);
	const sessionManager = SessionManager.inMemory("/tmp");
	const deliver = vi.fn(deliverIrcMessage ?? (async (_message: IrcMessage) => "woken" as const));
	const root = registry.register({
		id: "Main",
		kind: "main",
		displayName: "Main",
		session: { sessionManager, deliverIrcMessage: deliver } as unknown as AgentSessionHandle,
	});
	const list = vi.fn(async () => [peer]);
	const send = vi.fn(
		async (
			_sessionId: string,
			payload: SessionIrcPayload,
			_isSenderCurrent?: () => boolean,
		): Promise<IrcDeliveryReceipt> => ({ to: payload.to, outcome: "woken" }),
	);
	bus.setSessionTransport(root, { list, send });
	vi.spyOn(IrcBus, "global").mockReturnValue(bus);
	const tool = new IrcTool({
		cwd: "/tmp",
		agentRegistry: registry,
		getAgentId: () => root.id,
		getSessionFile: () => null,
	});
	return { bus, deliver, list, registry, root, send, sessionManager, tool };
}

afterEach(() => vi.restoreAllMocks());

describe("session-addressed IRC", () => {
	it("discovers exact live IDs and sends to a remote primary despite a same-named local primary", async () => {
		const { bus, deliver, root, send, tool } = fixture();
		const discovery = await tool.execute("discover", { op: "sessions" });
		expect(discovery.content).toEqual([{ type: "text", text: expect.stringContaining(JSON.stringify(peer.title)) }]);
		expect(discovery.content).toEqual([
			{ type: "text", text: expect.stringContaining(JSON.stringify(peer.sessionId)) },
		]);
		const result = await tool.execute("send", { op: "send", session: peer.sessionId, message: "compare findings" });
		expect(result.isError).not.toBe(true);
		expect(result.details?.receipts).toEqual([{ to: peer.sessionId, outcome: "woken" }]);
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith(
			peer.sessionId,
			{ actingId: "Main", to: "Main", body: "compare findings", progress: undefined },
			expect.any(Function),
		);
		const remote = { ...peer, direction: "outbound", actingId: "Main", role: "primary" } as const;
		expect(result.details?.outgoing?.remote).toEqual(remote);
		expect(bus.historyForRoot(root)).toEqual([
			expect.objectContaining({ message: expect.objectContaining({ remote }), outcome: "woken" }),
		]);
		expect(deliver).not.toHaveBeenCalled();
		expect(bus.unansweredSends(root.id, 0)).toEqual([]);
	});

	it("rejects mixed destinations and exact-ID misses without calling any local or remote recipient", async () => {
		const { deliver, send, tool } = fixture();
		for (const args of [
			{ session: peer.sessionId, to: "Main" },
			{ session: peer.sessionId, group: "everyone" },
			{ session: peer.sessionId, replyTo: "unrelated-message" },
			{ session: peer.primaryId },
			{ session: peer.title },
			{ session: "remote" },
			{ session: ` ${peer.sessionId}` },
		]) {
			const result = await tool.execute("send", { op: "send", message: "should not arrive", ...args });
			expect(result.isError).toBe(true);
		}
		expect(send).not.toHaveBeenCalled();
		expect(deliver).not.toHaveBeenCalled();
	});

	it("delivers an attested inbound actor to the exact receiving root, without settling a local reply wait", async () => {
		const { bus, deliver, root, registry } = fixture();
		const local = vi.fn(async () => "injected" as const);
		registry.register({
			id: "Scout",
			kind: "sub",
			displayName: "Scout",
			parentId: root.id,
			session: { deliverIrcMessage: local } as unknown as AgentSessionHandle,
		});
		await bus.send({ from: root.id, to: "Scout", body: "Local question" });
		const controller = new AbortController();
		const waiting = bus.wait(root.id, { from: "Scout" }, 0, controller.signal).catch(() => null);
		try {
			const origin: SessionIrcOrigin = { ...peer, actingId: "Scout", role: "agent" };
			const payload = { actingId: "not-the-origin", to: root.id, body: "Remote Scout's findings" };
			expect(await bus.receiveSessionMessage(root, origin, payload)).toEqual({ to: root.id, outcome: "woken" });
			const inbound = bus.historyForRoot(root).at(-1)?.message;
			expect(inbound).toMatchObject({
				from: "Scout",
				to: root.id,
				body: payload.body,
				remote: { ...peer, actingId: "Scout", direction: "inbound", role: "agent" },
			});
			expect(deliver).toHaveBeenCalledTimes(1);
			expect(deliver).toHaveBeenCalledWith(inbound);
			expect(bus.unansweredSends(root.id, 0)).toEqual([expect.objectContaining({ to: "Scout" })]);
			await bus.send({ from: "Scout", to: root.id, body: "Local answer" });
			expect((await waiting)?.body).toBe("Local answer");
		} finally {
			controller.abort();
		}
	});

	it("allows a live subagent to speak as itself but not an operator or another root", async () => {
		const { bus, registry, root, send } = fixture();
		for (const [id, kind, parentId] of [
			["Child", "sub", root.id],
			["Advisor", "advisor", root.id],
			["OtherRoot", "main", undefined],
		] as const) {
			registry.register({ id, kind, parentId, displayName: id, session: root.session });
		}
		registry.register({
			id: "Operator",
			kind: "operator",
			parentId: root.id,
			displayName: "Operator",
			session: null,
		});
		await expect(bus.sendToSession("Operator", peer.sessionId, "No operator route")).rejects.toThrow(
			"not authorized",
		);
		await expect(bus.sendToSession("Advisor", peer.sessionId, "Not an active subagent")).rejects.toThrow(
			"not authorized",
		);
		await expect(bus.sendToSession("OtherRoot", peer.sessionId, "Other tree")).rejects.toThrow("not enabled");
		await bus.sendToSession("Child", peer.sessionId, "Child report");
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith(
			peer.sessionId,
			expect.objectContaining({ actingId: "Child" }),
			expect.any(Function),
		);
	});

	it("does not send if the root's route closes during peer lookup", async () => {
		const { bus, list, root, send } = fixture();
		const deferred = Promise.withResolvers<(typeof peer)[]>();
		list.mockImplementationOnce(() => deferred.promise);
		const request = bus.sendToSession(root.id, peer.sessionId, "Do not send");
		bus.setSessionTransport(root, null);
		deferred.resolve([peer]);
		await expect(request).rejects.toThrow("changed before delivery");
		expect(send).not.toHaveBeenCalled();
	});

	it("fences a transport hand-off if the exact sender detaches after peer lookup", async () => {
		const { bus, registry, root, send } = fixture();
		const child = registry.register({
			id: "Child",
			kind: "sub",
			displayName: "Child",
			parentId: root.id,
			session: root.session,
		});
		const entered = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		send.mockImplementationOnce(async (_id, payload, isSenderCurrent) => {
			entered.resolve();
			await proceed.promise;
			return isSenderCurrent?.()
				? { to: payload.to, outcome: "woken" }
				: { to: payload.to, outcome: "failed", error: "Sender detached" };
		});
		const request = bus.sendToSession(child.id, peer.sessionId, "Do not send from a detached child");
		await entered.promise;
		try {
			registry.detachSession(child.id, child);
		} finally {
			proceed.resolve();
		}
		await expect(request).rejects.toThrow("Sender detached");
	});

	it("records remote progress from a primary without waking the idle recipient", async () => {
		const agent = new Agent({ initialState: { systemPrompt: [], messages: [], tools: [] } });
		const sessionManager = SessionManager.inMemory("/tmp");
		const wakeForIrc = vi.fn();
		const bridge = new IrcBridge({
			agent,
			sessionManager,
			isDisposed: () => false,
			isStreaming: () => false,
			planModeEnabled: () => false,
			emitSessionEvent: async () => {},
			wakeForIrc,
		});
		const { bus, root } = fixture(message => bridge.deliver(message));
		const origin: SessionIrcOrigin = { ...peer, actingId: peer.primaryId, role: "primary" };
		const payload = { actingId: peer.primaryId, to: root.id, body: "Still investigating", progress: true };
		const remote = { ...origin, direction: "inbound" };
		expect(await bus.receiveSessionMessage(root, origin, payload)).toEqual({ to: root.id, outcome: "injected" });
		expect(wakeForIrc).not.toHaveBeenCalled();
		expect(bus.historyForRoot(root)).toEqual([
			expect.objectContaining({
				outcome: "injected",
				message: expect.objectContaining({ body: payload.body, progress: true, noWake: true, remote }),
			}),
		]);
		expect(agent.state.messages).toEqual([
			expect.objectContaining({
				role: "custom",
				attribution: "agent",
				details: expect.objectContaining({ remote }),
			}),
		]);
	});

	it("reports recipient rejection, records failure, and rejects traffic after the root changes conversations", async () => {
		const { bus, deliver, root, send, sessionManager, tool } = fixture();
		send.mockResolvedValueOnce({ to: "Main", outcome: "failed", error: "Rejected by receiver" });
		const result = await tool.execute("send", { op: "send", session: peer.sessionId, message: "Not delivered" });
		expect(result.isError).toBe(true);
		expect(result.details?.receipts).toEqual([
			{ to: peer.sessionId, outcome: "failed", error: "Rejected by receiver" },
		]);
		expect(bus.historyForRoot(root)).toEqual([
			expect.objectContaining({ outcome: "failed", error: "Rejected by receiver" }),
		]);
		await sessionManager.newSession({ drop: true });
		const origin: SessionIrcOrigin = { ...peer, actingId: "Main", role: "primary" };
		const receipt = await bus.receiveSessionMessage(root, origin, {
			actingId: "Main",
			to: root.id,
			body: "Stale DM",
		});
		expect(receipt.outcome).toBe("failed");
		expect(await tool.execute("discover", { op: "sessions" })).toMatchObject({ isError: true });
		expect(bus.historyForRoot(root)).toEqual([]);
		expect(deliver).not.toHaveBeenCalled();
	});
});
