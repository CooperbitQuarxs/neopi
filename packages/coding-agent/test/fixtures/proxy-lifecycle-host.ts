import * as fs from "node:fs/promises";
import * as os from "node:os";
import { spyOn } from "bun:test";

const occupiedEntry = process.env.NPI_TEST_OCCUPIED_TMP_ENTRY;
if (occupiedEntry) {
	// Exercise the filesystem-sidecar branch on Linux without touching the real
	// shared temp directory. The legacy mkdir sees a real, conflicting fixture file.
	if (process.platform === "linux") spyOn(os, "platform").mockReturnValue("freebsd");
	const legacyLockDir = `/tmp/npi-proxy-leases-${process.getuid!()}`;
	const mkdir = fs.mkdir;
	spyOn(fs, "mkdir").mockImplementation(
		new Proxy(mkdir, {
			apply(mkdir, thisArg, args: [unknown, ...unknown[]]) {
				if (args[0] === legacyLockDir) args[0] = occupiedEntry;
				return Reflect.apply(mkdir, thisArg, args);
			},
		}),
	);
}

const implicitHealthTarget = process.env.NPI_TEST_IMPLICIT_HEALTH_TARGET;
if (implicitHealthTarget) {
	// Do not assume port 4000 is free or contact an operator's real gateway.
	const realFetch = globalThis.fetch;
	globalThis.fetch = Object.assign(
		(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.href !== "http://127.0.0.1:4000/healthz") {
				throw new Error(`Unexpected implicit pairing probe: ${url.origin}`);
			}
			return realFetch(new URL("/healthz", implicitHealthTarget), init);
		},
		{ preconnect: realFetch.preconnect },
	);
}
