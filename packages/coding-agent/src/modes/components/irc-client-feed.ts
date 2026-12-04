import { visibleWidth, wrapTextWithAnsi } from "@oh-my-pi/pi-tui";
import { agentColored, agentTinted } from "@oh-my-pi/pi-tui/overlays/agent-identity";
import { clockTime } from "@oh-my-pi/pi-tui/overlays/irc-viewer";
import { sanitizeDisplaySingleLine, sanitizeDisplayText } from "@oh-my-pi/pi-tui/overlays/extensions/display-text";
import { theme } from "@oh-my-pi/pi-tui/theme";
import type { IrcLogEntry } from "@oh-my-pi/pi-tui/tools/irc";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { ircEntryId } from "../../irc/client-model";

/** The sender's colour bar down the left of each message. */
const RAIL = "▎";
/** The selected message's gutter, in the accent so it never reads as Main's rail. */
const CURSOR = "▍";
/** Consecutive messages from one sender closer together than this share one header. */
const GROUP_WINDOW_MS = 5 * 60_000;

/** Where the selection and the viewport sit in the conversation, from the last render. */
export interface IrcFeedPosition {
	/** 1-based index of the selected message. */
	index: number;
	total: number;
	/** Messages wholly below the viewport. */
	below: number;
}

interface FeedLayout {
	bodies: (readonly string[])[];
	/** Whether each entry continues the previous sender's group (no header, no gap). */
	grouped: boolean[];
	/** Whether a day rule precedes each entry. */
	newDay: boolean[];
	/** First line of each entry's block (gap and day rule included); one extra end offset. */
	starts: number[];
}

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
	#position: IrcFeedPosition = { index: 0, total: 0, below: 0 };
	/** Whether the last render grouped by route as well as sender (Traffic), so motions lay out the same rows. */
	#traffic = false;

	get following(): boolean {
		return this.#follow && this.#page >= 0;
	}

	/** The selection and viewport as of the last render. */
	get position(): IrcFeedPosition {
		return this.#position;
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

	/** Move the selection by half the visible rows, always at least one message. */
	halfPage(entries: readonly IrcLogEntry[], delta: -1 | 1): void {
		const selected = this.selected(entries);
		if (!selected) return;
		const index = entries.indexOf(selected);
		const { starts } = this.#layout(entries, this.#traffic);
		const target = starts[index]! + delta * Math.max(1, Math.floor(this.#height / 2));
		let next = index + delta;
		if (delta > 0) while (next < entries.length - 1 && starts[next]! < target) next++;
		else while (next > 0 && starts[next]! > target) next--;
		this.select(entries, next);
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

	#layout(entries: readonly IrcLogEntry[], traffic: boolean): FeedLayout {
		const width = this.#width;
		const starts = [0];
		const grouped: boolean[] = [];
		const newDay: boolean[] = [];
		const bodies = entries.map((entry, index) => {
			let body = this.#cache.get(entry);
			if (!body) {
				const text = sanitizeDisplayText(entry.message.groupText ?? entry.message.body);
				body = text.split("\n").flatMap(line => (line ? wrapTextWithAnsi(line, Math.max(1, width - 2)) : [""]));
				this.#cache.set(entry, body);
			}
			const previous = entries[index - 1]?.message;
			const { message } = entry;
			const day =
				previous !== undefined && new Date(previous.ts).toDateString() !== new Date(message.ts).toDateString();
			const joined =
				previous !== undefined &&
				!day &&
				previous.from === message.from &&
				message.ts - previous.ts < GROUP_WINDOW_MS &&
				(!traffic || (previous.group === message.group && previous.to === message.to));
			grouped.push(joined);
			newDay.push(day);
			// A blank line separates each group from the next; a day change adds its rule.
			const lead = index === 0 || joined ? 0 : 1 + Number(day);
			starts.push(starts[starts.length - 1]! + lead + Number(!joined) + body.length);
			return body;
		});
		return { bodies, grouped, newDay, starts };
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
		this.#traffic = traffic;
		const { bodies, grouped, newDay, starts } = this.#layout(entries, traffic);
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
		const firstHidden = starts.findIndex((start, index) => index < entries.length && start >= top + height);
		this.#position = {
			index: selected ? entries.indexOf(selected) + 1 : 0,
			total: entries.length,
			below: firstHidden < 0 ? 0 : entries.length - firstHidden,
		};
		const output: string[] = [];
		for (let index = 0; index < entries.length; index++) {
			if (starts[index + 1]! <= top) continue;
			if (output.length >= height) break;
			const entry = entries[index]!;
			const { message } = entry;
			const chosen = showCursor && entry === selected;
			const rail = chosen ? theme.fg("accent", CURSOR) : agentColored(theme, message.from, RAIL);
			// The whole selected block is lit, padded so the band spans the pane.
			const paint = (line: string) =>
				chosen ? theme.bg("selectedBg", line + " ".repeat(Math.max(0, width - visibleWidth(line)))) : line;
			const rows: string[] = [];
			if (index > 0 && !grouped[index]) {
				if (newDay[index]) {
					const date = ` ${new Date(message.ts).toDateString()} `;
					const side = Math.max(0, width - visibleWidth(date));
					rows.push(
						theme.fg(
							"dim",
							`${theme.boxRound.horizontal.repeat(Math.floor(side / 2))}${date}${theme.boxRound.horizontal.repeat(Math.ceil(side / 2))}`,
						),
					);
				}
				rows.push("");
			}
			if (!grouped[index]) {
				const to = traffic
					? ` ${theme.fg("dim", "→")} ${sanitizeDisplaySingleLine(message.group ? `#${message.group}` : entry.broadcast ? "all" : name(message.to))}`
					: "";
				const sender = sanitizeDisplaySingleLine(name(message.from));
				rows.push(
					paint(
						`${rail}${agentColored(theme, message.from, theme.bold(sender))}${to}  ${theme.fg("dim", clockTime(message.ts).slice(0, 5))}`,
					),
				);
			}
			const { outcome, error } = entry;
			const state =
				outcome === "failed"
					? `  ${theme.fg("error", t("overlays.irc_client.delivery.failed", { error: sanitizeDisplaySingleLine(error ?? "") }))}`
					: outcome === "queued"
						? `  ${theme.fg("dim", t("overlays.irc_viewer.irc_viewer_queued"))}`
						: "";
			const body = bodies[index]!;
			for (let line = 0; line < body.length; line++) {
				const text = `${rail} ${agentTinted(theme, message.from, body[line]!)}${line === body.length - 1 ? state : ""}`;
				rows.push(paint(text));
			}
			const skip = Math.max(0, top - starts[index]!);
			if (output.length === 0) this.#anchor = { id: ircEntryId(entry), line: skip };
			for (const row of rows.slice(skip)) {
				if (output.length >= height) break;
				output.push(row);
			}
		}
		return output;
	}
}
