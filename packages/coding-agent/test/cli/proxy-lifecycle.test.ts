import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");
const NETWORK_GUARD = path.resolve(import.meta.dir, "../fixtures/proxy-loopback-only.ts");
const MODEL = "claude-sonnet-4-6";
const DEADLINE = 90_000;

function mockBroker(label: string, providers: readonly string[]) {
	const token = `${label}-broker-secret`;
	let ready = true;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			if (!ready || req.headers.get("authorization") !== `Bearer ${token}`) {
				return Response.json({ error: "unauthorized" }, { status: 401 });
			}
			const pathname = new URL(req.url).pathname;
			const now = Date.now();
			if (pathname === "/v1/snapshot")
				return Response.json({
					generation: 1,
					generatedAt: now,
					serverNowMs: now,
					refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: 0 },
					credentials: providers.map((provider, index) => ({
						id: index + 1,
						provider,
						identityKey: null,
						rotatesInMs: null,
						credential: { type: "api_key", key: `${label}-provider-secret` },
					})),
				});
			if (pathname === "/v1/usage") return Response.json({ generatedAt: now, reports: [] });
			if (pathname === "/v1/usage/observed") return Response.json({ ok: true });
			return new Response(null, { status: 404 });
		},
	});
	return {
		server,
		token,
		deny: () => {
			ready = false;
		},
	};
}

function profile(
	home: string,
	name: string,
	broker: { token: string; server: Bun.Server<undefined> },
	environment: Record<string, string> = {},
) {
	const root = path.join(home, ".omp-proxy-test", "profiles", name);
	function spawn(args: string[], guarded = false) {
		return Bun.spawn(
			[process.execPath, ...(guarded ? ["--preload", NETWORK_GUARD] : []), CLI, "--profile", name, ...args],
			{
				cwd: home,
				env: {
					HOME: home,
					USERPROFILE: home,
					PATH: process.env.PATH,
					PI_CONFIG_DIR: ".omp-proxy-test",
					PI_CODING_AGENT_DIR: path.join(root, "agent"),
					OMP_AUTH_BROKER_URL: broker.server.url.origin,
					OMP_AUTH_BROKER_TOKEN: broker.token,
					NO_COLOR: "1",
					...environment,
				},
				stdout: "pipe",
				stderr: "pipe",
				stdin: "ignore",
			},
		);
	}
	const cmd = async (...args: string[]) => {
		const proc = spawn(args);
		const [stdout, stderr, exit] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
		return { stdout, stderr, exit };
	};
	return { root, cmd, spawn };
}

interface Status {
	running: boolean;
	ready: boolean;
	listener: { url: string; hostname: string; port: number; pid: number };
	broker: { ready: boolean; credentialCount: number };
}

async function status(client: {
	cmd: (...args: string[]) => Promise<{ stdout: string; stderr: string; exit: number }>;
}): Promise<Status> {
	const reply = await client.cmd("proxy", "status", "--json");
	if (!reply.stdout) throw new Error(reply.stderr);
	return JSON.parse(reply.stdout) as Status;
}

function api(url: string, route: string, token?: string, init: RequestInit = {}): Promise<Response> {
	return fetch(`${url}${route}`, {
		...init,
		headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers },
		signal: AbortSignal.timeout(10_000),
	});
}

test(
	"detached start, racing start, stale runtime and broker readiness are profile-local",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-process-"));
		const firstBroker = mockBroker("personal", []);
		const secondBroker = mockBroker("office", ["fixture-no-provider"]);
		let forwarded = false;
		const ambientProxy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				forwarded = true;
				return new Response(null, { status: 502 });
			},
		});
		const first = profile(home, "home", firstBroker);
		const second = profile(home, "office", secondBroker);
		try {
			const starts = await Promise.all([
				first.cmd("proxy", "start", "--bind=127.0.0.1:0", "--json"),
				first.cmd("proxy", "start", "--bind=127.0.0.1:0", "--json"),
				first.cmd("proxy", "start", "--bind=0.0.0.0:0"),
			]);
			expect(
				starts
					.slice(0, 2)
					.map(result => result.exit)
					.sort(),
			).toEqual([0, 1]);
			expect(starts[2]?.stderr).toContain("must listen on a numeric loopback address");
			expect(starts.slice(0, 2).find(result => result.exit === 1)?.stderr).toContain("already running");
			const firstLive = await status(first);
			expect(firstLive).toMatchObject({
				running: true,
				ready: true,
				listener: { hostname: "127.0.0.1" },
				broker: { credentialCount: 0 },
			});
			expect(firstLive.listener.port).toBeGreaterThan(0);
			expect(new URL(firstLive.listener.url).port).toBe(String(firstLive.listener.port));
			expect((await api(firstLive.listener.url, "/healthz")).ok).toBe(true);
			expect((await api(firstLive.listener.url, "/v1/models")).status).toBe(401);

			// A stale record pointing at a real gateway (with even its private control
			// metadata intact) cannot be used from another profile to report or stop it.
			const firstRuntime = path.join(first.root, "auth-gateway.runtime.json");
			const secondRuntime = path.join(second.root, "auth-gateway.runtime.json");
			await fs.mkdir(second.root, { recursive: true });
			await fs.copyFile(firstRuntime, secondRuntime);
			expect((await status(second)).running).toBe(false);
			expect((await second.cmd("proxy", "stop", "--json")).stdout.trim()).toBe('{"stopped":false}');
			expect((await status(first)).running).toBe(true);
			const started = await second.cmd("proxy", "start", "--bind=127.0.0.1:0");
			expect(started.exit, started.stderr).toBe(0);
			const secondLive = await status(second);
			expect(secondLive.broker.credentialCount).toBe(1);
			expect(secondLive.listener.port).not.toBe(firstLive.listener.port);

			const created = await first.cmd("proxy", "key", "create", "personal-ci", "--all-models");
			expect(created.exit, created.stderr).toBe(0);
			const key = created.stdout.trim();
			const owner = (await Bun.file(path.join(first.root, "auth-gateway.token")).text()).trim();
			const proxiedEnv = profile(home, "home", firstBroker, {
				HTTP_PROXY: ambientProxy.url.origin,
				http_proxy: ambientProxy.url.origin,
				NO_PROXY: "",
			});
			const admin = await proxiedEnv.cmd("proxy", "admin", "link");
			expect(admin.stdout.trim()).toBe(`${firstLive.listener.url}/admin`);
			expect(forwarded).toBe(false);
			expect((await api(firstLive.listener.url, "/stop", owner, { method: "POST" })).status).toBe(404);
			expect(JSON.stringify(firstLive)).not.toContain(owner);
			expect(JSON.stringify(firstLive)).not.toContain(firstBroker.token);
			expect((await api(firstLive.listener.url, "/admin/api/keys", key)).status).toBe(403);
			expect((await api(firstLive.listener.url, "/v1/models", key)).status).toBe(200);
			expect((await api(secondLive.listener.url, "/v1/models", key)).status).toBe(401);
			expect((await api(secondLive.listener.url, "/admin/api/keys", owner)).status).toBe(401);
			expect((await second.cmd("proxy", "key", "list", "--json")).stdout.trim()).toBe('{"keys":[]}');

			firstBroker.deny();
			expect(await status(first)).toMatchObject({ running: true, ready: false, broker: { ready: false } });
			expect((await status(second)).ready).toBe(true);
			const revoked = await first.cmd("proxy", "key", "revoke", "personal-ci");
			expect(revoked.exit, revoked.stderr).toBe(0);
			expect((await api(firstLive.listener.url, "/v1/models", key)).status).toBe(401);
			expect((await first.cmd("proxy", "stop", "--json")).stdout.trim()).toBe('{"stopped":true}');
			expect(await Bun.file(firstRuntime).exists()).toBe(false);
			await expect(api(firstLive.listener.url, "/healthz")).rejects.toThrow();
			expect((await status(second)).ready).toBe(true);
		} finally {
			await Promise.all([first.cmd("proxy", "stop"), second.cmd("proxy", "stop")]);
			await Promise.all([firstBroker.server.stop(true), secondBroker.server.stop(true), ambientProxy.stop(true)]);
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	DEADLINE,
);

test(
	"stop shuts down foreground legacy serve, aborts provider SSE and flushes metered state",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-stream-"));
		const broker = mockBroker("stream", ["anthropic"]);
		const providerCancelled = Promise.withResolvers<void>();
		let upstreamTurns = 0;
		const upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (
					new URL(req.url).pathname !== "/v1/messages" ||
					req.headers.get("x-api-key") !== "stream-provider-secret"
				) {
					return new Response(null, { status: 401 });
				}
				await req.json();
				const held = ++upstreamTurns === 2;
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						const events: Array<{ type: string; [key: string]: unknown }> = [
							{
								type: "message_start",
								message: {
									id: "msg_live",
									type: "message",
									role: "assistant",
									model: MODEL,
									content: [],
									usage: { input_tokens: 20, output_tokens: 0 },
								},
							},
							{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
							{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "before shutdown" } },
						];
						if (!held) {
							events.push(
								{ type: "content_block_stop", index: 0 },
								{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
								{ type: "message_stop" },
							);
						}
						controller.enqueue(
							new TextEncoder().encode(
								events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
							),
						);
						if (!held) controller.close();
					},
					cancel() {
						if (held) providerCancelled.resolve();
					},
				});
				return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
			},
		});
		const client = profile(home, "stream", broker, { ANTHROPIC_BASE_URL: upstream.url.origin });
		await fs.mkdir(client.root, { recursive: true });
		const runtime = Bun.file(path.join(client.root, "auth-gateway.runtime.json"));
		const published = (async () => {
			for await (const _ of fs.watch(client.root, { signal: AbortSignal.timeout(12_000) })) {
				if (await runtime.exists()) return;
			}
			throw new Error("Runtime watcher stopped before proxy startup.");
		})();
		const proc = client.spawn(["auth-gateway", "serve", "--bind=127.0.0.1:0"], true);
		const stderr = proc.stderr.text();
		const stdout = proc.stdout.text();
		try {
			await Promise.race([
				published,
				proc.exited.then(async exit => {
					throw new Error(`Foreground proxy exited with ${exit}: ${await stderr}`);
				}),
			]);
			const live = await status(client);
			expect(live).toMatchObject({ running: true, ready: true, broker: { credentialCount: 1 } });
			const issued = await client.cmd(
				"proxy",
				"key",
				"create",
				"stream",
				`--models=anthropic/${MODEL}`,
				"--cap-usd=10",
			);
			expect(issued.exit, issued.stderr).toBe(0);
			const token = issued.stdout.trim();
			const message: RequestInit = {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: `anthropic/${MODEL}`,
					stream: true,
					max_tokens: 256,
					messages: [{ role: "user", content: "hello" }],
				}),
			};
			const completed = await api(live.listener.url, "/v1/messages", token, message);
			expect(await completed.text()).toContain("event: message_stop");
			const response = await api(live.listener.url, "/v1/messages", token, message);
			if (response.status !== 200) throw new Error(`Proxy returned ${response.status}: ${await response.text()}`);
			const reader = response.body!.getReader();
			const decoder = new TextDecoder();
			let partial = "";
			while (!partial.includes("before shutdown")) {
				const { value, done } = await reader.read();
				if (done) throw new Error(`Proxy stopped the stream without content: ${partial}`);
				partial += decoder.decode(value, { stream: true });
			}
			const closed = (async () => {
				try {
					while (!(await reader.read()).done) {
						/* Drain until the listener closes. */
					}
				} catch (error) {
					if (error instanceof Error && error.name === "TimeoutError") throw error;
				}
			})();
			const stopped = await client.cmd("proxy", "stop");
			expect(stopped.exit, stopped.stderr).toBe(0);
			expect(await proc.exited, await stderr).toBe(0);
			await Promise.all([closed, providerCancelled.promise]);
			expect(await Bun.file(path.join(client.root, "auth-gateway.runtime.json")).exists()).toBe(false);
			const spend = (await Bun.file(path.join(client.root, "auth-gateway.spend.json")).json()) as {
				windows: { period: string; client: string; enforcedTotalUsd: number }[];
			};
			const month = spend.windows.find(record => record.period === "month");
			expect(month?.client).toBe("stream");
			expect(month?.enforcedTotalUsd ?? 0).toBeGreaterThan(0);
			const drain = await Bun.file(path.join(client.root, "auth-gateway.drain.json")).json();
			expect(drain.pending).toEqual([
				{
					credentialId: 1,
					requests: expect.arrayContaining([expect.objectContaining({ client: "stream", model: MODEL })]),
				},
			]);
		} finally {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			await Promise.all([proc.exited, upstream.stop(true), broker.server.stop(true), stdout]);
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	DEADLINE,
);
