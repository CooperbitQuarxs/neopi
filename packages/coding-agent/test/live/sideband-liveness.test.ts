/**
 * Live server-event delivery across the call's two channels: the sideband WebSocket and the native
 * peer's `oai-events` data channel. A sideband that stays OPEN but delivers nothing (a half-open TCP
 * connection) must not make the call deaf, and a call whose server stops emitting events on every
 * channel must end visibly instead of talking on unheard.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type LivePhase, LiveSessionController, type LiveTranscript } from "@oh-my-pi/pi-coding-agent/live/controller";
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

	/** Client events sent over the data channel. */
	readonly sent: LiveClientMessage[] = [];
	async sendEvent(payload: string): Promise<void> {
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
	readyState = 0;
	binaryType = "arraybuffer";
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;
	readonly sent: LiveClientMessage[] = [];
	pings = 0;
	answersPings = true;
	terminated = false;
	#alive = true;
	readonly #pongListeners: Array<() => void> = [];

	constructor() {
		FakeSideband.instances.push(this);
		queueMicrotask(() => {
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
async function elapse(ms: number, step = 1_000): Promise<void> {
	for (let passed = 0; passed < ms; passed += step) {
		vi.advanceTimersByTime(Math.min(step, ms - passed));
		await settle();
	}
}

/** The voice model speaks for `ms` in ~50 ms output windows; `during` runs once per window. */
async function speak(peer: FakePeer, ms: number, during?: (elapsed: number) => void): Promise<void> {
	for (let elapsed = 0; elapsed < ms; elapsed += 50) {
		vi.advanceTimersByTime(50);
		peer.level(0.5);
		during?.(elapsed);
		await settle(4);
	}
}

async function connectedTransport(options: { sdpOffer?: string } = {}) {
	installFakes();
	const events: LiveServerEvent[] = [];
	let lost = 0;
	const transport = new LiveTransport({
		authStorage: {} as AuthStorage,
		endpoint: { baseUrl: ENDPOINT },
		sessionId: "live-sideband-test",
		instructions: "Be brief.",
		voice: "marin",
		model: "gpt-realtime",
		sdpOffer: options.sdpOffer,
		callbacks: {
			onEvent: event => events.push(event),
			onOutputLevel() {},
			onEventDeliveryLost: () => {
				lost += 1;
			},
		},
	});
	await transport.connect();
	return {
		transport,
		events,
		get lost() {
			return lost;
		},
		peer: FakePeer.instances[0],
		sideband: FakeSideband.instances[0]!,
	};
}

function liveHarness() {
	const transcripts: Array<LiveTranscript | undefined> = [];
	const speech: string[] = [];
	const deliveries: string[] = [];
	const phases: LivePhase[] = [];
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
			onPhase: phase => phases.push(phase),
			onLevels() {},
			onTranscript: transcript => transcripts.push(transcript),
			onTerminal: error => terminal.push(error),
			onUserSpeech: ({ text, final }) => {
				if (final) speech.push(text);
			},
		},
		extractAssistantText: () => "",
		createTransport: options => new LiveTransport({ ...options, endpoint: { baseUrl: ENDPOINT } }),
		createRecorder: () => ({ stop() {} }),
	});
	return { controller, transcripts, speech, deliveries, phases, terminal };
}

const REQUEST = "Run the focused live suites and report back.";
const userDelta = { type: "input_transcript.added", item: { text: REQUEST } };
const userDone = { type: "turn.done", turn: { role: "user", transcript: REQUEST } };
const delegation = {
	type: "delegation.created",
	item: { type: "delegation", target: "client", id: "dlg-stalled", content: [] },
};

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	FakePeer.instances = [];
	FakeSideband.instances = [];
	FakeSideband.refuse = false;
});

describe("live server events with a stalled sideband", () => {
	test("data-channel transcripts and delegations still reach the controller", async () => {
		installFakes();
		const h = liveHarness();
		try {
			await h.controller.start();
			FakeSideband.instances[0]!.stall();
			const peer = FakePeer.instances[0]!;
			for (const event of [userDelta, userDone, delegation]) peer.emit(event);
			await settle();
			expect(h.speech).toEqual([REQUEST]);
			expect(h.transcripts.some(transcript => transcript?.text.includes(REQUEST))).toBe(true);
			expect(h.deliveries.join("\n")).toContain(REQUEST);
			expect(h.terminal).toEqual([]);
		} finally {
			await h.controller.stop();
		}
	});

	test("reconnects a sideband that falls silent while the data channel delivers", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport();
		const stalled = call.sideband;
		stalled.stall();
		call.peer!.emit(userDelta);
		expect(call.events).toEqual([userDelta as LiveServerEvent]);

		vi.advanceTimersByTime(4_999);
		expect(FakeSideband.instances).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(stalled.terminated).toBe(true);
		expect(FakeSideband.instances).toHaveLength(2);

		// Sends wait for the replacement instead of vanishing into the dead socket.
		const reply = buildSessionContextAppend("The suites passed.");
		await call.transport.send(reply);
		const replacement = FakeSideband.instances[1]!;
		expect(replacement.sent).toEqual([reply]);

		// The replacement's copy of a data-channel event is still delivered once.
		call.peer!.emit(userDone);
		replacement.emit(userDone);
		expect(call.events).toEqual([userDelta, userDone] as LiveServerEvent[]);
		await call.transport.close();
	});

	test("reconnects a sideband that stops answering pings", async () => {
		vi.useFakeTimers();
		// A caller-owned peer: the sideband is the only event channel.
		const call = await connectedTransport({ sdpOffer: "v=0 offer" });
		await elapse(15_000);
		expect(call.sideband.pings).toBe(1);
		call.sideband.stall();
		await elapse(30_000);
		expect(call.sideband.terminated).toBe(true);
		expect(FakeSideband.instances).toHaveLength(2);
		expect(call.events).toEqual([]);
		await call.transport.close();
	});

	test("keeps a sideband whose server never answers pings", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport({ sdpOffer: "v=0 offer" });
		call.sideband.answersPings = false;
		await elapse(120_000, 5_000);
		expect(call.sideband.pings).toBe(1);
		expect(FakeSideband.instances).toHaveLength(1);
		await call.transport.close();
	});

	test("does not judge the sideband by events only the data channel carries", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport();
		call.peer!.emit({ type: "output_audio_buffer.stopped" });
		await elapse(10_000);
		expect(FakeSideband.instances).toHaveLength(1);
		await call.transport.close();
	});

	test("keeps the call on a healthy data channel when the sideband cannot reconnect", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport();
		const peer = call.peer!;
		vi.spyOn(Bun, "sleep").mockResolvedValue(undefined);
		call.sideband.stall();
		FakeSideband.refuse = true;
		peer.emit(userDelta);
		vi.advanceTimersByTime(5_000);

		// Client events go over `oai-events` once every reconnection attempt is refused.
		const reply = buildSessionContextAppend("The suites passed.");
		await call.transport.send(reply);
		expect(FakeSideband.instances.length).toBeGreaterThan(1);
		expect(peer.sent).toEqual([reply]);

		// Server events still arrive, and nothing ends the call.
		peer.emit(userDone);
		peer.emit(delegation);
		expect(call.events).toEqual([userDelta, userDone, delegation] as LiveServerEvent[]);
		await call.transport.send(reply);
		expect(peer.sent).toEqual([reply, reply]);
		await call.transport.close();
	});

	test("reports an error when the sideband is lost and no data channel can carry the call", async () => {
		// A caller-owned peer: NeoPi has no data channel of its own to fall back on.
		const call = await connectedTransport({ sdpOffer: "v=0 offer" });
		vi.spyOn(Bun, "sleep").mockResolvedValue(undefined);
		FakeSideband.refuse = true;
		call.sideband.close(1006);
		await expect(call.transport.send(buildSessionContextAppend("unheard"))).rejects.toThrow(/not connected/);
		const failure = call.events.at(-1);
		expect(failure?.type).toBe("error");
		expect(failure?.type === "error" && failure.message).toContain("could not reconnect");
		await call.transport.close();
	});
});

describe("live server events on both channels", () => {
	test("each event is delivered once, from whichever channel carries it first", async () => {
		const call = await connectedTransport();
		const peer = call.peer!;
		const later = { type: "output_transcript.added", item: { text: "On it" } };
		// Copies may differ in per-connection metadata such as event ids.
		peer.emit({ ...userDelta, event_id: "evt_data_1" });
		call.sideband.emit({ ...userDelta, event_id: "evt_sideband_1" });
		call.sideband.emit(userDone);
		peer.emit(userDone);
		// A delta repeated by the server is two events, not a duplicate.
		peer.emit(later);
		peer.emit(later);
		call.sideband.emit(later);
		call.sideband.emit(later);
		expect(call.events).toEqual([userDelta, userDone, later, later] as LiveServerEvent[]);
		await call.transport.close();
	});
});

describe("live calls whose server stops emitting events", () => {
	test("speech with transcripts never trips the watchdog", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport();
		const peer = call.peer!;
		await speak(peer, 60_000, elapsed => {
			if (elapsed % 1_000 === 0) {
				const event = { type: "output_transcript.added", item: { text: `${elapsed} ` } };
				peer.emit(event);
				call.sideband.emit(event);
			}
		});
		expect(FakeSideband.instances).toHaveLength(1);
		expect(call.lost).toBe(0);
		await call.transport.close();
	});

	test("tells the voice model and ends the call when no channel delivers events while it speaks", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness();
		try {
			await h.controller.start();
			const peer = FakePeer.instances[0]!;
			// The server goes quiet on both channels, while the voice model keeps answering.
			await speak(peer, 16_000);
			expect(FakeSideband.instances).toHaveLength(2);
			expect(h.terminal).toEqual([]);

			await speak(peer, 16_000);
			const notices = FakeSideband.instances[1]!.sent.filter(
				message => message.type === "session.context.append" && message.channel === undefined,
			);
			expect(notices).toHaveLength(1);
			expect(JSON.stringify(notices[0])).toContain("connection to the agent was lost");
			expect(h.terminal).toEqual([]);

			await elapse(6_000);
			expect(h.terminal).toHaveLength(1);
			expect(h.terminal[0]?.message).toContain("stopped delivering transcripts and delegations");
			expect(h.phases).toContain("error");
		} finally {
			await h.controller.stop();
		}
	});
});
