import { t } from "@oh-my-pi/pi-utils/i18n";
import { menuHintLines } from "../components/menu-hints";
import type { SettingItem } from "../components/settings-list";
import { col, span, text } from "../native/describe";
import type { NativeNode } from "../native/node";
import { plainText } from "../native/spans";
import { theme } from "../theme/theme";
import { replaceTabs, visibleWidth, wrapTextWithAnsi } from "../utils";
import { SETTINGS_FILE_SCOPES, type SettingsValueDetail, type SettingsValueDetails } from "./settings-defs";

/** The same fields drive the frame band, native text, and the full read-only details. */
function fields(details: SettingsValueDetails, value: (detail: SettingsValueDetail) => string): string[] {
	return [
		...SETTINGS_FILE_SCOPES.map(scope => t(`settings.inspector.${scope}`, { value: value(details[scope]) })),
		t("settings.inspector.effective", {
			value: value(details.effective),
			winner: details.shadowed ? t("settings.inspector.shadowed", { winner: details.winner }) : details.winner,
		}),
	];
}

export function settingsValuesText(details: SettingsValueDetails, compactWidth?: number): string {
	return fields(details, detail =>
		compactWidth !== undefined && visibleWidth(detail.value) > compactWidth
			? (detail.summary ?? t("settings.inspector.long_value"))
			: detail.value,
	).join(" · ");
}

export function settingsValuesRows(details: SettingsValueDetails, width: number, full = false): string[] {
	const text = settingsValuesText(details);
	if (full) return menuHintLines(text, width, "");
	// Reserve the same band for adjacent rows. Keep normal scalar values, but
	// summarize a long path/collection so the band cannot consume the list.
	const height = width >= 64 ? 2 : 4;
	let lines = menuHintLines(text, width, "");
	if (lines.length > height) {
		lines = menuHintLines(settingsValuesText(details, Math.max(12, Math.floor(width / 3))), width, "");
	}
	while (lines.length < height) lines.push("");
	return lines;
}

export function settingsHelpRows(item: SettingItem, width: number): string[] {
	const lines: string[] = [];
	if (item.warning) {
		const warning = `${theme.symbol("status.warning")} ${item.warning}`;
		for (const line of wrapTextWithAnsi(replaceTabs(warning), width)) lines.push(theme.fg("warning", line));
	}
	if (item.description) {
		for (const line of wrapTextWithAnsi(replaceTabs(item.description), width)) lines.push(theme.fg("muted", line));
	}
	return lines;
}

export function describeSettingsHelp(item: SettingItem): NativeNode {
	return col(
		[
			...(item.warning ? [text([span(plainText(item.warning), "warning")], { wrap: "word" })] : []),
			...(item.description ? [text([span(plainText(item.description), "muted")], { wrap: "word" })] : []),
		],
		{ role: "omp.settings.help", gap: "xs" },
	);
}
