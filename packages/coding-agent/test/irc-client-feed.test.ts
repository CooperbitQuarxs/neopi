import { afterEach, describe, expect, it } from "bun:test";
import { IrcClientFeed } from "@oh-my-pi/pi-coding-agent/modes/components/irc-client-feed";
import { visibleWidth } from "@oh-my-pi/pi-tui";
import { agentColored } from "@oh-my-pi/pi-tui/overlays/agent-identity";
import { createTheme, getBuiltinThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { setThemeInstance, theme } from "@oh-my-pi/pi-tui/theme/theme";
import type { IrcLogEntry } from "@oh-my-pi/pi-tui/tools/irc";

const SGR_FG = /\x1b\[38;[25];[\d;]+m/g;

function entry(id: string, from: string, body: string, ts: number): IrcLogEntry {
	return { message: { id, from, to: "Main", group: "everyone", body, ts }, outcome: "injected", broadcast: false };
}

/** The foreground escapes that open on a line, in order. */
function foregrounds(line: string): string[] {
	return line.match(SGR_FG) ?? [];
}

const entries = [
	entry("m1", "alpha", "first message from alpha that is long enough to wrap onto a second line", 1),
	entry("m2", "beta", "beta replies", 2),
];

const original = theme;
afterEach(() => setThemeInstance(original));

describe("IRC client feed", () => {
	for (const mode of ["dark", "light"] as const) {
		it(`separates messages and marks each with its sender's colour (${mode})`, () => {
			setThemeInstance(createTheme(getBuiltinThemes()[mode]!, { mode: "truecolor" }));
			const width = 40;
			const lines = new IrcClientFeed().render(entries, width, 30, false, id => id, false);
			const plain = lines.map(line => Bun.stripANSI(line));
			const beta = plain.findIndex(line => line.includes("beta") && !line.includes("replies"));
			// alpha: header + two wrapped body lines, then the blank separator, then beta.
			expect(plain[beta - 1]).toBe("");
			expect(plain.at(-1)).toContain("beta replies");
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);

			for (const [from, rows] of [
				["alpha", lines.slice(0, beta - 1)],
				["beta", lines.slice(beta)],
			] as const) {
				const color = foregrounds(agentColored(theme, from, "x"))[0]!;
				const [header, ...body] = rows;
				// Rail and name carry the agent's own colour.
				expect(foregrounds(header!)[0]).toBe(color);
				expect(Bun.stripANSI(header!).startsWith("▎")).toBe(true);
				expect(header!.includes(`${color}${theme.bold(from)}`)).toBe(true);
				for (const line of body) {
					expect(Bun.stripANSI(line).startsWith("▎ ")).toBe(true);
					const [rail, text] = foregrounds(line);
					expect(rail).toBe(color);
					// The body leans toward the agent's colour without taking it.
					expect(text).toBeDefined();
					expect(text).not.toBe(color);
					expect(text).not.toBe(foregrounds(theme.fg("text", "x"))[0]);
				}
			}
		});
	}

	it("counts the separator rows when following the live edge", () => {
		setThemeInstance(createTheme(getBuiltinThemes().dark!, { mode: "truecolor" }));
		const many = Array.from({ length: 6 }, (_, index) => entry(`m${index}`, "alpha", `body ${index}`, index));
		const lines = new IrcClientFeed().render(many, 40, 5, false, id => id, false);
		const plain = lines.map(line => Bun.stripANSI(line));
		expect(plain).toHaveLength(5);
		expect(plain.at(-1)).toContain("body 5");
		expect(plain.at(-3)).toBe("");
	});
});
