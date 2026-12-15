import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";

it.skipIf(process.platform === "win32")("captures a selected FIFO without waiting for a writer", () => {
	using directory = TempDir.createSync("transcript-selection-");
	const fifo = path.resolve(directory.join("selected.jsonl"));
	expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
	// A synchronous FIFO open would block the test runner itself. Bound it
	// in another process; no writer ever connects.
	const probe = Bun.spawnSync(
		[
			process.execPath,
			"-e",
			`
			import { AgentRegistry } from "../../src/registry/agent-registry";
			const registry = new AgentRegistry();
			const selection = registry.watchTranscriptTarget(process.env.TEST_TRANSCRIPT_FIFO, true);
			console.log(selection.existed);
			selection.release();
		`,
		],
		{
			cwd: import.meta.dir,
			env: { ...process.env, TEST_TRANSCRIPT_FIFO: fifo },
			timeout: 4000,
			killSignal: "SIGKILL",
		},
	);
	expect(probe.exitCode, probe.stderr.toString()).toBe(0);
	expect(probe.stdout.toString().trim()).toBe("true");
});

it("follows exact committed transcript moves, including an inverse move", async () => {
	const registry = new AgentRegistry();
	const source = path.resolve("a/root.jsonl");
	const destination = path.resolve("b/root.jsonl");
	const before = path.resolve("a/root/child.jsonl");
	const after = path.resolve("b/root/child.jsonl");
	const unrelated = path.resolve("c/root/child.jsonl");
	const finish = await registry.beginTranscriptMove(source);
	const pending = registry.reserveSubagentTranscript("Child", before);
	expect(pending).toBeInstanceOf(Promise);
	registry.rebaseSessionFiles(source, destination, [[before, after]]);
	finish();
	const reservation = await pending;
	reservation.release();
	expect(reservation.parentFile).toBe(after);
	expect(registry.resolveSubagentParent("Child", unrelated)).toBe(unrelated);
	expect(registry.resolveSubagentParent("Child", path.resolve("a/root/unrecorded.jsonl"))).toBe(
		path.resolve("a/root/unrecorded.jsonl"),
	);
	const captured = registry.watchTranscriptTarget(after);
	registry.rebaseSessionFiles(destination, source, [[after, before]]);
	expect(registry.resolveSubagentParent("Child", after)).toBe(before);
	expect(registry.resolveSubagentParent("Child", before)).toBe(before);
	captured.release();
	expect(registry.resolveSubagentParent("Child", after)).toBe(after);
});

it("does not apply an earlier move to a live parent that reopened the source path", () => {
	const registry = new AgentRegistry();
	const source = path.resolve("a/root.jsonl");
	const destination = path.resolve("b/root.jsonl");
	registry.rebaseSessionFiles(source, destination, []);
	registry.register({
		id: "Parent",
		kind: "main",
		displayName: "Parent",
		sessionFile: destination,
		session: { sessionManager: { getSessionFile: () => source } } as AgentSessionHandle,
	});
	expect(registry.resolveSubagentParent("Parent", source)).toBe(source);
});
