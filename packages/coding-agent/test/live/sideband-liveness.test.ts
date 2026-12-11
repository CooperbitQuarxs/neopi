/**
 * Live server-event delivery across the call's two channels: the sideband WebSocket and the native
 * peer's `oai-events` data channel. One channel receives at a time. A sideband that stays OPEN but
 * delivers nothing (a half-open TCP connection) must not leave the call deaf, nothing short of
 * protocol evidence condemns a sideband, and a call whose events stop arriving warns instead of
 * talking on unheard or being ended on a guess.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveTranscript } from "@oh-my-pi/pi-coding-agent/live/controller";
import {
	buildSessionContextAppend,
	type LiveClientMessage,
	type LiveServerEvent,
} from "@oh-my-pi/pi-coding-agent/live/protocol";
import { LiveTransport } from "@oh-my-pi/pi-coding-agent/live/transport";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as natives from "@oh-my-pi/pi-natives";
import { asGlobalFetch } from "../helpers/fetch-mock";

const ENDPOINT = "http://127.0.0.1:9/v1";
const SOCKET_OPEN = 1;
const SOCKET_CLOSED = 3;

/** Stand-in for the native media peer: the test drives its data channel and output levels. */
class FakePeer {
	static instances: FakePeer[] = [];
	readonly #onEvent: (error: Error | null, payload: string) => void;
	readonly #onLevel: (error: Error | null, level: number) => void;
	/** Client events sent over the data channel. */
	readonly sent: LiveClientMessage[] = [];
	rejectSends = false;

	constructor(
		onEvent: (error: Error | null, payload: string) => void,
		onLevel: (error: Error | null, level: number) => void,
	) {
		this.#onEvent = onEvent;
		this.#onLevel = onLevel;
		FakePeer.instances.push(this);
	}

	async createOffer(): Promise<string> {
		return "v=0 offer";
	}
	async acceptAnswer(): Promise<void> {}
	async waitForOpen(): Promise<void> {}
	playbackQueueStats(): { queuedMs: number; droppedMs: number } {
		return { queuedMs: 0, droppedMs: 0 };
	}
	pushAudio(): boolean {
		return true;
	}
	setMuted(): void {}
	setOutputSuppressed(): void {}
	async close(): Promise<void> {}
	async sendEvent(payload: string): Promise<void> {
		if (this.rejectSends) throw new Error("data channel closed");
		this.sent.push(JSON.parse(payload));
	}

	/** One `oai-events` data-channel payload. */
	emit(event: object): void {
		this.#onEvent(null, JSON.stringify(event));
	}

	/** One speaker output-level window. */
	level(level: number): void {
		this.#onLevel(null, level);
	}
}

/**
 * Stand-in for the sideband WebSocket. Once {@link stall}ed it behaves like a half-open TCP
 * connection: it still reports OPEN, but delivers nothing and swallows sends and pings.
 */
class FakeSideband {
	static instances: FakeSideband[] = [];
	/** New connections fail before opening. */
	static refuse = false;
	/** New connections never finish their handshake. */
	static hang = false;
	/** New connections belong to a server that never answers pings. */
	static ignoresPings = false;
	readyState = 0;
	binaryType = "arraybuffer";
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;
	readonly sent: LiveClientMessage[] = [];
	pings = 0;
	readonly answersPings = !FakeSideband.ignoresPings;
	terminated = false;
	#alive = true;
	readonly #pongListeners: Array<() => void> = [];

	constructor() {
		FakeSideband.instances.push(this);
		if (FakeSideband.hang) return;
		queueMicrotask(() => {
			if (this.readyState === SOCKET_CLOSED) return;
			if (FakeSideband.refuse) {
				this.readyState = SOCKET_CLOSED;
				this.onclose?.({ code: 1006, reason: "" });
				return;
			}
			this.readyState = SOCKET_OPEN;
			this.onopen?.();
		});
	}

	addEventListener(type: string, listener: () => void): void {
		if (type === "pong") this.#pongListeners.push(listener);
	}
	send(data: string): void {
		if (this.#alive) this.sent.push(JSON.parse(data));
	}
	ping(): void {
		this.pings += 1;
		if (!this.#alive || !this.answersPings) return;
		queueMicrotask(() => {
			for (const listener of this.#pongListeners) listener();
		});
	}
	close(code = 1000, reason = ""): void {
		if (this.readyState === SOCKET_CLOSED) return;
		this.readyState = SOCKET_CLOSED;
		queueMicrotask(() => this.onclose?.({ code, reason }));
	}
	terminate(): void {
		this.terminated = true;
		this.close(1006);
	}

	/** One server event on this sideband. */
	emit(event: object): void {
		if (this.#alive) this.onmessage?.({ data: JSON.stringify(event) });
	}

	stall(): void {
		this.#alive = false;
	}
}

/** Route the transport's native peer, sideband WebSocket and signaling request to fakes. */
function installFakes(): void {
	vi.spyOn(natives, "LiveWebRtcPeer").mockImplementation(function (
		onEvent: (error: Error | null, payload: string) => void,
		onLevel: (error: Error | null, level: number) => void,
	) {
		return new FakePeer(onEvent, onLevel);
	} as never);
	vi.spyOn(globalThis, "WebSocket").mockImplementation(function () {
		return new FakeSideband();
	} as never);
	Object.assign(globalThis.WebSocket, { CONNECTING: 0, OPEN: SOCKET_OPEN, CLOSING: 2, CLOSED: SOCKET_CLOSED });
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(
			() => new Response("v=0 answer", { status: 201, headers: { Location: "/v1/realtime/calls/rtc_fake" } }),
		),
	);
}

/** Drain the promise chains a delivered event starts (socket opens, delegation dispatch). */
async function settle(rounds = 32): Promise<void> {
	for (let round = 0; round < rounds; round += 1) await Promise.resolve();
}

/** Advance fake time in steps, letting socket callbacks run between them. */
async function elapse(ms: number, step = 500): Promise<void> {
	for (let passed = 0; passed < ms; passed += step) {
		vi.advanceTimersByTime(Math.min(step, ms - passed));
		await settle();
	}
}

/** The voice model speaks one response of `ms` in ~50 ms output windows, then falls quiet. */
async function respond(peer: FakePeer, ms: number, during?: (elapsed: number) => void): Promise<void> {
	for (let elapsed = 0; elapsed < ms; elapsed += 50) {
		vi.advanceTimersByTime(50);
		peer.level(0.5);
		during?.(elapsed);
		await settle(4);
	}
	await elapse(1_000);
}

async function connectedTransport(options: { sdpOffer?: string } = {}) {
	installFakes();
	const events: LiveServerEvent[] = [];
	const transport = new LiveTransport({
		authStorage: {} as AuthStorage,
		endpoint: { baseUrl: ENDPOINT },
		sessionId: "live-sideband-test",
		instructions: "Be brief.",
		voice: "marin",
		model: "gpt-realtime",
		sdpOffer: options.sdpOffer,
		callbacks: { onEvent: event => events.push(event), onOutputLevel() {} },
	});
	await transport.connect();
	await settle();
	return { transport, events, peer: FakePeer.instances[0], sideband: FakeSideband.instances[0]! };
}

function liveHarness(options: { sdpOffer?: string } = {}) {
	const transcripts: Array<LiveTranscript | undefined> = [];
	const speech: string[] = [];
	const deliveries: string[] = [];
	const stalls: Array<{ voiceTold: boolean } | undefined> = [];
	const terminal: Array<Error | undefined> = [];
	const artifactDir = mkdtempSync(join(tmpdir(), "live-sideband-"));
	const session = {
		agent: { peekFollowUpQueue: () => [], followUp() {}, clearFollowUpQueue() {} },
		modelRegistry: { authStorage: {} },
		settings: Settings.isolated(),
		sessionId: "live-sideband-test",
		sessionManager: {
			getCwd: () => process.cwd(),
			allocateArtifactPath: async () => ({ id: "t", path: join(artifactDir, "t.live-transcript.log") }),
		},
		subscribe: () => () => {},
		isStreaming: false,
		isBashRunning: false,
		isEvalRunning: false,
		abort: async () => {},
		sendCustomMessageWithReceipt(message: { content: string }) {
			deliveries.push(message.content);
			return { accepted: Promise.resolve(), completed: new Promise<boolean>(() => {}), cancel: () => false };
		},
	} as unknown as AgentSession;
	const controller = new LiveSessionController({
		session,
		callbacks: {
			onPhase() {},
			onLevels() {},
			onTranscript: transcript => transcripts.push(transcript),
			onTerminal: error => terminal.push(error),
			onUserSpeech: ({ text, final }) => {
				if (final) speech.push(text);
			},
			onDeliveryStall: stall => stalls.push(stall),
		},
		extractAssistantText: () => "",
		createTransport: transportOptions => new LiveTransport({ ...transportOptions, endpoint: { baseUrl: ENDPOINT } }),
		createRecorder: () => ({ stop() {} }),
		sdpOffer: options.sdpOffer,
	});
	return { controller, transcripts, speech, deliveries, stalls, terminal };
}

/** Voice-model notices sent at session level with no channel: the ones it speaks. */
function spokenNotices(sent: LiveClientMessage[]): string[] {
	return sent.flatMap(message =>
		message.type === "session.context.append" && message.channel === undefined
			? [message.content.map(part => part.text).join("")]
			: [],
	);
}

const REQUEST = "Run the focused live suites and report back.";
const userDelta = { type: "input_transcript.added", item: { text: REQUEST } };
const userDone = { type: "turn.done", turn: { role: "user", transcript: REQUEST } };
const delegation = {
	type: "delegation.created",
	item: { type: "delegation", target: "client", id: "dlg-stalled", content: [] },
};
const said = (text: string) => ({ type: "output_transcript.added", item: { text } });

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	FakePeer.instances = [];
	FakeSideband.instances = [];
	FakeSideband.refuse = false;
	FakeSideband.hang = false;
	FakeSideband.ignoresPings = false;
});

describe("live calls whose sideband goes half-open", () => {
	test("transcripts and delegations reach the controller over the data channel", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness();
		try {
			await h.controller.start();
			await settle();
			FakeSideband.instances[0]!.stall();
			await elapse(3_000);
			const peer = FakePeer.instances[0]!;
			for (const event of [userDelta, userDone, delegation]) peer.emit(event);
			// The data channel's events prompt a ping; the half-open sideband never answers it.
			await elapse(10_000);
			expect(h.speech).toEqual([REQUEST]);
			expect(h.transcripts.some(transcript => transcript?.text.includes(REQUEST))).toBe(true);
			expect(h.deliveries.join("\n")).toContain(REQUEST);
			expect(h.terminal).toEqual([]);
		} finally {
			await h.controller.stop();
		}
	});

	test("a delegation from a reattached sideband never overtakes the transcript it depends on", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness();
		try {
			await h.controller.start();
			await settle();
			FakeSideband.instances[0]!.close(1006);
			await settle();
			const replacement = FakeSideband.instances[1]!;
			expect(replacement.readyState).toBe(SOCKET_OPEN);
			// The replacement attached after the operator spoke: it sees only the handoff.
			replacement.emit(delegation);
			const peer = FakePeer.instances[0]!;
			for (const event of [userDelta, userDone, delegation]) peer.emit(event);
			await settle();
			expect(h.speech).toEqual([REQUEST]);
			expect(h.deliveries.join("\n")).toContain(REQUEST);
		} finally {
			await h.controller.stop();
		}
	});

	test("replays only what the data channel carried after the sideband's last event", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport();
		const peer = call.peer!;
		const [a, b, c, d] = [said("a"), said("b"), said("c"), said("d")];
		call.sideband.emit(a);
		call.sideband.emit(b);
		for (const event of [a, b, c, d]) peer.emit(event);
		call.sideband.close(1006);
		await settle();
		expect(call.events).toEqual([a, b, c, d] as LiveServerEvent[]);
		await call.transport.close();
	});

	test("skips a lagging data channel's copies of events the sideband delivered just before failover", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport();
		const peer = call.peer!;
		const [a, b, c] = [said("a"), said("b"), said("c")];
		call.sideband.emit(a);
		call.sideband.emit(b);
		peer.emit(a);
		call.sideband.close(1006);
		await settle();
		peer.emit(b);
		peer.emit(c);
		expect(call.events).toEqual([a, b, c] as LiveServerEvent[]);
		await call.transport.close();
	});
});

describe("live sideband liveness", () => {
	test("the sideband's events are delivered exactly as it sends them, whatever the data channel carries", async () => {
		const call = await connectedTransport();
		const peer = call.peer!;
		const yes = said(" yes");
		// The same text on both channels may be one event or two; only the receiving channel decides.
		peer.emit(yes);
		call.sideband.emit(userDelta);
		call.sideband.emit(yes);
		peer.emit(userDelta);
		peer.emit(yes);
		call.sideband.emit(yes);
		expect(call.events).toEqual([userDelta, yes, yes] as LiveServerEvent[]);
		await call.transport.close();
	});

	test("a data-only event never condemns a sideband that answers pings", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport();
		await elapse(3_000);
		call.peer!.emit(userDelta);
		await elapse(30_000);
		expect(call.sideband.terminated).toBe(false);
		expect(FakeSideband.instances).toHaveLength(1);
		await call.transport.close();
	});

	test("replaces a sideband that stops answering pings it used to answer", async () => {
		vi.useFakeTimers();
		// A caller-owned peer: the sideband is the only event channel.
		const call = await connectedTransport({ sdpOffer: "v=0 offer" });
		call.sideband.stall();
		await elapse(25_000);
		expect(call.sideband.terminated).toBe(true);
		expect(FakeSideband.instances).toHaveLength(2);
		const reply = buildSessionContextAppend("The suites passed.");
		await call.transport.send(reply);
		expect(FakeSideband.instances[1]!.sent).toEqual([reply]);
		await call.transport.close();
	});

	test("keeps a sideband whose server never answers pings", async () => {
		vi.useFakeTimers();
		FakeSideband.ignoresPings = true;
		const call = await connectedTransport({ sdpOffer: "v=0 offer" });
		await elapse(120_000, 5_000);
		expect(call.sideband.pings).toBeGreaterThan(1);
		expect(call.sideband.terminated).toBe(false);
		expect(FakeSideband.instances).toHaveLength(1);
		await call.transport.close();
	});

	test("keeps the call on a healthy data channel when the sideband cannot reconnect", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport();
		const peer = call.peer!;
		FakeSideband.refuse = true;
		call.sideband.close(1006);
		await elapse(2_000);
		expect(FakeSideband.instances).toHaveLength(4);

		// Client events go over `oai-events`, and server events keep arriving.
		const reply = buildSessionContextAppend("The suites passed.");
		await call.transport.send(reply);
		expect(peer.sent).toEqual([reply]);
		for (const event of [userDelta, userDone, delegation]) peer.emit(event);
		expect(call.events).toEqual([userDelta, userDone, delegation] as LiveServerEvent[]);
		await call.transport.close();
	});

	test("reports an error when the sideband is lost and no data channel can carry the call", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport({ sdpOffer: "v=0 offer" });
		FakeSideband.refuse = true;
		call.sideband.close(1006);
		const outcome = call.transport.send(buildSessionContextAppend("unheard")).then(
			() => undefined,
			(error: Error) => error.message,
		);
		await elapse(2_000);
		expect(await outcome).toContain("not connected");
		const failure = call.events.at(-1);
		expect(failure?.type).toBe("error");
		expect(failure?.type === "error" && failure.message).toContain("could not reconnect");
		await call.transport.close();
	});
});

describe("stopping a live call while its sideband reconnects", () => {
	test("stops during a reconnection handshake", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness({ sdpOffer: "v=0 offer" });
		await h.controller.start();
		await settle();
		FakeSideband.hang = true;
		FakeSideband.instances[0]!.close(1006);
		await settle();
		const handshake = FakeSideband.instances[1]!;
		let stopped = false;
		void h.controller.stop().then(() => {
			stopped = true;
		});
		await settle(128);
		expect(stopped).toBe(true);
		expect(handshake.readyState).toBe(SOCKET_CLOSED);
		expect(h.terminal).toEqual([undefined]);
	});

	test("stops during reconnection backoff", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness({ sdpOffer: "v=0 offer" });
		await h.controller.start();
		await settle();
		FakeSideband.refuse = true;
		FakeSideband.instances[0]!.close(1006);
		await settle();
		expect(FakeSideband.instances).toHaveLength(2);
		let stopped = false;
		void h.controller.stop().then(() => {
			stopped = true;
		});
		await settle(128);
		expect(stopped).toBe(true);
		await elapse(10_000);
		expect(FakeSideband.instances).toHaveLength(2);
		expect(h.terminal).toEqual([undefined]);
	});
});

describe("live calls whose events stop arriving", () => {
	test("warns, tells the voice model, and clears the warning when delivery recovers", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness();
		try {
			await h.controller.start();
			await settle();
			const peer = FakePeer.instances[0]!;
			const sideband = FakeSideband.instances[0]!;
			// The server goes quiet on both channels while the voice model keeps answering.
			await respond(peer, 1_000);
			expect(h.stalls).toEqual([]);
			await respond(peer, 1_000);
			expect(h.stalls).toEqual([{ voiceTold: true }]);
			expect(spokenNotices(sideband.sent).join("\n")).toContain("can no longer hear the call");

			// A startup frame is not a transcript: the warning stands.
			sideband.emit({ type: "session.started", session: { id: "sess_again" } });
			expect(h.stalls).toEqual([{ voiceTold: true }]);
			sideband.emit(said("I'm here"));
			expect(h.stalls).toEqual([{ voiceTold: true }, undefined]);

			// A fresh outage warns again. The response after recovery is credited with that transcript.
			for (let response = 0; response < 3; response += 1) await respond(peer, 1_000);
			expect(h.stalls).toEqual([{ voiceTold: true }, undefined, { voiceTold: true }]);
			expect(h.terminal).toEqual([]);
		} finally {
			await h.controller.stop();
		}
	});

	test("raises no warning when the delivery check restores events", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness();
		try {
			await h.controller.start();
			await settle();
			const peer = FakePeer.instances[0]!;
			FakeSideband.instances[0]!.stall();
			await respond(peer, 1_000);
			await respond(peer, 1_000);
			// The check's ping is unanswered; meanwhile the data channel carries the operator's words.
			peer.emit(userDelta);
			await elapse(12_000);
			expect(h.transcripts.some(transcript => transcript?.text.includes(REQUEST))).toBe(true);
			expect(h.stalls).toEqual([]);
		} finally {
			await h.controller.stop();
		}
	});

	test("warns only after a slow sideband reconnection settles, telling the voice model over the data channel", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness();
		try {
			await h.controller.start();
			await settle();
			const peer = FakePeer.instances[0]!;
			FakeSideband.instances[0]!.stall();
			FakeSideband.hang = true;
			await respond(peer, 1_000);
			await respond(peer, 1_000);
			// Unanswered ping (10 s), then three 5 s handshakes that never complete.
			await elapse(14_000);
			expect(FakeSideband.instances.length).toBeGreaterThan(1);
			expect(h.stalls).toEqual([]);
			await elapse(14_000);
			expect(h.stalls).toEqual([{ voiceTold: true }]);
			expect(spokenNotices(peer.sent).join("\n")).toContain("can no longer hear the call");
			expect(h.terminal).toEqual([]);
		} finally {
			await h.controller.stop();
		}
	});

	test("says when the voice model could not be told", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness();
		try {
			await h.controller.start();
			await settle();
			const peer = FakePeer.instances[0]!;
			peer.rejectSends = true;
			FakeSideband.refuse = true;
			FakeSideband.instances[0]!.close(1006);
			await elapse(2_000);
			await respond(peer, 1_000);
			await respond(peer, 1_000);
			expect(h.stalls).toEqual([{ voiceTold: false }]);
			expect(h.terminal).toEqual([]);
		} finally {
			await h.controller.stop();
		}
	});

	test("responses with transcripts, even a single final one per response, never warn", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness();
		try {
			await h.controller.start();
			await settle();
			const peer = FakePeer.instances[0]!;
			const sideband = FakeSideband.instances[0]!;
			for (let response = 0; response < 3; response += 1) {
				await respond(peer, 40_000, elapsed => {
					if (elapsed === 39_950)
						sideband.emit({ type: "turn.done", turn: { role: "assistant", transcript: "…" } });
				});
			}
			await respond(peer, 5_000, elapsed => {
				if (elapsed % 1_000 === 0) sideband.emit(said(`${elapsed} `));
			});
			expect(h.stalls).toEqual([]);
			expect(FakeSideband.instances).toHaveLength(1);
		} finally {
			await h.controller.stop();
		}
	});
});
