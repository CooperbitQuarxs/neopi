// Only preloaded in the proxy subprocess test. Discovery can fall back to the
// bundled catalog, but no test credential may leave the loopback fixture.
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
	async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.origin === "https://api.anthropic.com" && url.pathname === "/v1/models") {
			const loopback = process.env.ANTHROPIC_BASE_URL;
			if (loopback) return realFetch(new URL(`${url.pathname}${url.search}`, loopback), init);
		}
		if (url.hostname !== "127.0.0.1") throw new Error(`Non-loopback request refused in proxy test: ${url.origin}`);
		return realFetch(input, init);
	},
	{ preconnect: realFetch.preconnect },
);
