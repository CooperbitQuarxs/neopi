// Only preloaded in the proxy subprocess test. Discovery can fall back to the
// bundled catalog, but no test credential may leave the loopback fixture.
const realFetch = globalThis.fetch;
const stalledVideoNotification = process.env.NPI_TEST_STALLED_VIDEO_NOTIFICATION;
const openAIOrigin = process.env.NPI_TEST_OPENAI_ORIGIN;
globalThis.fetch = Object.assign(
	async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const url = new URL(input instanceof Request ? input.url : input);
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		if (
			method === "GET" &&
			(url.href === "https://catalog.stencil.so/models.json.zstd" || url.origin === "https://registry.npmjs.org")
		) {
			// Optional catalog and update metadata are unavailable in the fixture.
			return new Response(null, { status: 503 });
		}
		if (stalledVideoNotification && url.origin === "https://openrouter.ai" && method === "GET") {
			return Response.json({ data: [] });
		}
		if (
			stalledVideoNotification &&
			url.origin === "https://openrouter.ai" &&
			url.pathname === "/api/v1/videos" &&
			method === "POST"
		) {
			const notification = new URL(stalledVideoNotification);
			if (notification.hostname !== "127.0.0.1") throw new Error("Expected a loopback video notification");
			await realFetch(notification, { method: "POST" });
			// Deliberately ignore AbortSignal entirely; the gateway must stop waiting on its own.
			return Promise.withResolvers<Response>().promise;
		}
		if (url.origin === "https://api.anthropic.com" && url.pathname === "/v1/models") {
			const loopback = process.env.ANTHROPIC_BASE_URL;
			if (loopback) return realFetch(new URL(`${url.pathname}${url.search}`, loopback), init);
		}
		if (openAIOrigin && url.origin === "https://api.openai.com") {
			const target = new URL(`${url.pathname}${url.search}`, openAIOrigin);
			if (target.hostname !== "127.0.0.1") throw new Error("Expected a loopback OpenAI fixture");
			return realFetch(
				target,
				input instanceof Request
					? { method: input.method, headers: input.headers, body: input.body, signal: input.signal, ...init }
					: init,
			);
		}
		if (url.hostname !== "127.0.0.1") {
			// A discovery fallback could swallow a rejected fetch; fail the subprocess instead.
			process.stderr.write(`Non-loopback request refused in proxy test: ${url.origin}\n`);
			process.exit(1);
		}
		return realFetch(input, init);
	},
	{ preconnect: realFetch.preconnect },
);
