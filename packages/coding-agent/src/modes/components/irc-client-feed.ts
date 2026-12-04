import { wrapTextWithAnsi } from "@oh-my-pi/pi-tui";
import { agentColored, agentTinted } from "@oh-my-pi/pi-tui/overlays/agent-identity";
import { clockTime } from "@oh-my-pi/pi-tui/overlays/irc-viewer";
import { sanitizeDisplaySingleLine, sanitizeDisplayText } from "@oh-my-pi/pi-tui/overlays/extensions/display-text";
import { theme } from "@oh-my-pi/pi-tui/theme";
import type { IrcLogEntry } from "@oh-my-pi/pi-tui/tools/irc";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { ircEntryId } from "../../irc/client-model";

/** The sender's colour bar down the left of each message. */
const RAIL = "▎";

/** Full message rows, with a stable scroll anchor independent of delivery settlement and cursor movement. */
export class IrcClientFeed {
	#cache = new WeakMap<IrcLogEntry, readonly string[]>();
	#width = 0;
	#height = 1;
	#follow = true;
	#selection: string | undefined;
	#reveal = false;
	#anchor: { id: string; line: number } | undefined;
	#offset = 0;
	#page = 0;

	get following(): boolean {
		return this.#follow && this.#page >= 0;
	}

	reset(entryId?: string): void {
		this.#follow = !entryId;
		this.#selection = entryId;
		this.#reveal = !!entryId;
		this.#anchor = undefined;
		this.#offset = 0;
		this.#page = 0;
	}

	selected(entries: readonly IrcLogEntry[]): IrcLogEntry | undefined {
		return (
			(this.#selection &&
				entries.find(entry => ircEntryId(entry) === this.#selection || entry.message.id === this.#selection)) ||
			entries.at(-1)
		);
	}

	page(delta: -1 | 1): void {
		this.#page += delta * Math.max(1, this.#height - 1);
	}

	scroll(delta: -1 | 1): void {
		this.#page += delta;
	}

	move(entries: readonly IrcLogEntry[], delta: number): void {
		const selected = this.selected(entries);
		const index = selected ? entries.indexOf(selected) + delta : entries.length - 1;
		this.select(entries, index);
	}

	select(entries: readonly IrcLogEntry[], index: number): void {
		const entry = entries[Math.max(0, Math.min(entries.length - 1, index))];
		if (!entry) return;
		if (index >= entries.length - 1) this.reset();
		else {
			this.#selection = ircEntryId(entry);
			this.#follow = false;
			this.#reveal = true;
		}
	}

	render(
		entries: readonly IrcLogEntry[],
		width: number,
		height: number,
		showCursor: boolean,
		name: (id: string) => string,
		traffic: boolean,
	): string[] {
		if (width !== this.#width) {
			this.#width = width;
			this.#cache = new WeakMap();
		}
		this.#height = height;
		const starts = [0];
		const bodies = entries.map((entry, index) => {
			let body = this.#cache.get(entry);
			if (!body) {
				const text = sanitizeDisplayText(entry.message.groupText ?? entry.message.body);
				body = text.split("\n").flatMap(line => (line ? wrapTextWithAnsi(line, Math.max(1, width - 2)) : [""]));
				this.#cache.set(entry, body);
			}
			// A blank line separates each message from the next.
			starts.push(starts[starts.length - 1]! + 1 + body.length + (index < entries.length - 1 ? 1 : 0));
			return body;
		});
		const maxTop = Math.max(0, starts.at(-1)! - height);
		const anchor = this.#anchor ? entries.findIndex(entry => ircEntryId(entry) === this.#anchor?.id) : -1;
		let top = this.#follow ? maxTop : anchor >= 0 ? starts[anchor]! + this.#anchor!.line : this.#offset;
		let selected = this.selected(entries);
		if (this.#reveal && selected) {
			const index = entries.indexOf(selected);
			const start = starts[index]!;
			const end = starts[index + 1]!;
			if (start < top || end > top + height) top = start;
			this.#selection = ircEntryId(selected);
		}
		this.#reveal = false;
		const page = this.#page;
		this.#page = 0;
		top = Math.max(0, Math.min(maxTop, top + page));
		if (page !== 0) this.#follow = top === maxTop;
		if (page && traffic) {
			const index = starts.findIndex((start, index) => start < top + height && starts[index + 1]! > top);
			selected = this.#follow ? entries.at(-1) : entries[index];
			this.#selection = !this.#follow && selected ? ircEntryId(selected) : undefined;
		}
		this.#offset = top;
		const output: string[] = [];
		for (let index = 0; index < entries.length; index++) {
			if (starts[index + 1]! <= top) continue;
			if (output.length >= height) break;
			const entry = entries[index]!;
			const line = Math.max(0, top - starts[index]!);
			if (output.length === 0) this.#anchor = { id: ircEntryId(entry), line };
			if (line === 0) {
				const { message, outcome, error } = entry;
				const to = traffic
					? ` → ${sanitizeDisplaySingleLine(message.group ? `#${message.group}` : entry.broadcast ? "all" : name(message.to))}`
					: "";
				const sender = sanitizeDisplaySingleLine(name(message.from));
				const state =
					outcome === "failed"
						? `  ${theme.fg("error", t("overlays.irc_client.delivery.failed", { error: sanitizeDisplaySingleLine(error ?? "") }))}`
						: outcome === "queued"
							? `  ${theme.fg("dim", t("overlays.irc_viewer.irc_viewer_queued"))}`
							: "";
				// The selected header is lit: an accent gutter alone would match Main's accent-coloured rail.
				const chosen = showCursor && entry === selected;
				const header = `${chosen ? theme.fg("accent", "▍") : agentColored(theme, message.from, RAIL)}${theme.fg("dim", clockTime(message.ts))}  ${agentColored(theme, message.from, theme.bold(sender))}${to}${state}`;
				output.push(chosen ? theme.bg("selectedBg", header) : header);
			}
			const body = bodies[index]!;
			const rail = agentColored(theme, entry.message.from, RAIL);
			for (let bodyLine = Math.max(0, line - 1); bodyLine < body.length && output.length < height; bodyLine++) {
				output.push(`${rail} ${agentTinted(theme, entry.message.from, body[bodyLine]!)}`);
			}
			if (index < entries.length - 1 && output.length < height) output.push("");
		}
		return output;
	}
}
