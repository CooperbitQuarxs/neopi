import * as fs from "node:fs/promises";
import * as path from "node:path";
import { spyOn } from "bun:test";

const occupiedEntry = process.env.NPI_TEST_OCCUPIED_TMP_ENTRY;
if (occupiedEntry) {
	// Exercise the filesystem-sidecar branch on Linux without touching the real
	// shared temp directory. The legacy mkdir sees a real, conflicting fixture file.
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	if (process.platform === "linux") {
		const profileRoot = path.dirname(process.env.PI_CODING_AGENT_DIR!);
		const realpath = fs.realpath;
		spyOn(fs, "realpath").mockImplementation(
			new Proxy(realpath, {
				async apply(realpath, thisArg, args: [unknown, ...unknown[]]) {
					const resolved = await Reflect.apply(realpath, thisArg, args);
					if (args[0] === profileRoot) {
						// The lease decision immediately follows root canonicalization.
						// Restore the real platform before loading runtime/native code.
						Object.defineProperty(process, "platform", {
							configurable: true,
							get() {
								Object.defineProperty(process, "platform", platform);
								return "freebsd";
							},
						});
					}
					return resolved;
				},
			}),
		);
	}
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

const unreadableRuntime = process.env.NPI_TEST_UNREADABLE_RUNTIME_FILE;
if (unreadableRuntime) {
	const file = Bun.file;
	Bun.file = new Proxy(file, {
		apply(file, thisArg, args: [unknown, ...unknown[]]) {
			if (args[0] === unreadableRuntime) {
				// A best-effort caller can swallow the error but not the observed access.
				const message = "fixture: attempted runtime read";
				process.stderr.write(`${message}\n`);
				throw new Error(message);
			}
			return Reflect.apply(file, thisArg, args);
		},
	});
}

const implicitHealthTarget = process.env.NPI_TEST_IMPLICIT_HEALTH_TARGET;
if (implicitHealthTarget) {
	// Do not assume port 4000 is free or contact an operator's real gateway.
	const realFetch = globalThis.fetch;
	globalThis.fetch = Object.assign(
		(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.origin !== "http://127.0.0.1:4000" || !["/healthz", "/v1/models"].includes(url.pathname)) {
				throw new Error(`Unexpected implicit pairing probe: ${url.href}`);
			}
			return realFetch(new URL(url.pathname, implicitHealthTarget), init);
		},
		{ preconnect: realFetch.preconnect },
	);
}
