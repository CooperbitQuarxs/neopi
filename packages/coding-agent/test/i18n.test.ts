import { afterEach, describe, expect, test, vi } from "bun:test";
import * as i18n from "@oh-my-pi/pi-utils/i18n";
import { getCatalog, getLocale, setLocale, t } from "@oh-my-pi/pi-utils/i18n";
import { sanitizeErrorLine } from "@oh-my-pi/pi-tui/chrome/error-block";
import {
	getAllSettingDefs,
	getSettingDef,
	localizeSettingOption,
	type SettingsDisplayEntry,
} from "@oh-my-pi/pi-tui/overlays/settings-defs";
import { getSettingsListTheme, initTheme } from "@oh-my-pi/pi-tui/theme";
import { provenanceGlyph } from "@oh-my-pi/pi-tui/theme/provenance";
import { SettingsSelectorComponent } from "@oh-my-pi/pi-tui/overlays/settings-selector";
import { visibleWidth, wrapTextWithAnsi } from "@oh-my-pi/pi-tui/utils";
import { lookup } from "../src/config/registry";
import { createSettingsHost } from "../src/config/settings-ui";
import { Settings } from "../src/config/settings";
import { createPluginSettingsHost } from "../src/extensibility/plugins/settings-host";
import { cfgLanguage } from "../src/modes/settings";

afterEach(() => {
	vi.restoreAllMocks();
	setLocale("en");
});

describe("localization catalogs", () => {
	test("defaults to English and resolves bundled catalogs", () => {
		expect(getLocale()).toBe("en");
		expect(cfgLanguage.default).toBe("en");
		expect(cfgLanguage.enumValues).toEqual(["en", "es"]);
		expect(t("composer.placeholder")).toBe("Write a message…");
		expect(t("es", "composer.placeholder")).toBe("Escribe un mensaje…");
	});

	test("falls back to English and preserves unknown keys", () => {
		expect(getCatalog("es")["composer.placeholder"]).toBe("Escribe un mensaje…");
		expect(t("es", "settings.language.description")).toBe("Language used for translated interface text");
		expect(t("es", "composer.missing")).toBe("composer.missing");
	});

	test("interpolates provided values and leaves missing placeholders intact", () => {
		expect(t("unknown {name} {missing}", { name: "Ada" })).toBe("unknown Ada {missing}");
	});

	test("changes the active catalog for interface consumers", () => {
		setLocale("es");
		expect(getLocale()).toBe("es");
		expect(t("composer.placeholder")).toBe("Escribe un mensaje…");
	});

	test("updates cached setting labels when the language changes without changing the setting path", () => {
		const entries: SettingsDisplayEntry[] = [
			{
				path: "language",
				type: "enum",
				defaultValue: "en",
				ui: { tab: "interaction", label: "Language", description: "Language used for translated interface text" },
			},
		];
		expect(getSettingDef(entries, "language")?.label).toBe("Language");
		setLocale("es");
		expect(getSettingDef(entries, "language")?.label).toBe("Idioma");
		setLocale("en");
		expect(getSettingDef(entries, "language")?.label).toBe("Language");
	});

	test("preserves the host's current English copy when a setting has no Spanish translation", () => {
		const entries: SettingsDisplayEntry[] = [
			{
				path: "git.enabled",
				type: "boolean",
				defaultValue: true,
				ui: { tab: "interaction", label: "Git integration", description: "Current host description" },
			},
		];
		setLocale("es");
		const spanish = i18n.getCatalogOverrides("es");
		const {
			"settings.setting.git.enabled.label": _label,
			"settings.setting.git.enabled.description": _description,
			...withoutGit
		} = spanish;
		vi.spyOn(i18n, "getCatalogOverrides").mockReturnValue(withoutGit);
		expect(getSettingDef(entries, "git.enabled")).toMatchObject({
			label: "Git integration",
			description: "Current host description",
		});
	});

	test("explains early file reads in English and Spanish without changing the switch", () => {
		const path = "tools.speculativeExecution.enabled";
		const { entries } = createSettingsHost();
		const english = getSettingDef(entries, path);
		expect(english?.description).toContain(
			"An auto-approved read of a local text file like notes.txt can start while the call streams",
		);
		expect(english?.description).toContain("Code outlines may download grammars");

		setLocale("es");
		const spanish = getSettingDef(entries, path);
		expect(spanish?.description).toContain("Leer un texto local (p. ej. notes.txt) con aprobación automática");
		expect(spanish?.description).toContain("Cancelar puede desperdiciar trabajo");
		expect(spanish?.description).toContain("Un esquema puede descargar una gramática");
		expect(spanish).toMatchObject({ path, type: "boolean", defaultValue: false });
	});

	test("translates the hard mixture budget without making it editable", () => {
		const path = "moa.hard_budget_usd";
		setLocale("es");
		const { entries } = createSettingsHost();
		expect(entries.some(entry => entry.path === path)).toBe(true);
		expect(i18n.getCatalogOverrides()[`settings.setting.${path}.description`]).toContain("gasto");
		expect(getSettingDef(entries, path)).toBeUndefined();
	});

	test("explains that disabling cache requests does not prevent providers from caching", () => {
		const path = "providers.cacheRetention";
		const { entries } = createSettingsHost();
		const english = getSettingDef(entries, path);
		expect(
			english?.type === "submenu" && english.options.find(option => option.value === "none")?.description,
		).toContain("Providers may still cache automatically");

		setLocale("es");
		const spanish = getSettingDef(entries, path);
		expect(
			spanish?.type === "submenu" && spanish.options.find(option => option.value === "none")?.description,
		).toContain("Los proveedores aún pueden usar caché automáticamente");
	});

	test("fits visible Settings help and warnings at 80×24 and guards flat-row copy in both locales", async () => {
		await initTheme(false);
		// Flat row geometry didn't change with the help panel; these measured
		// Spanish label/value exceptions must not grow at 80 columns.
		const inheritedFlatRowCells: Record<string, number> = {
			"es: advisor.delivery.nit": 80,
			"es: chronicler.capture.drainMs": 84,
			"es: chronicler.capture.readPageSize": 78,
			"es: chronicler.capture.sleepPollMs": 76,
			"es: chronicler.capture.streamStallMs": 88,
			"es: chronicler.capture.unseenFlushChars": 79,
			"es: chronicler.index.overviewHopShare": 83,
			"es: chronicler.index.slugChars": 77,
			"es: chronicler.index.summaryResponseMultiplier": 81,
			"es: chronicler.recall.adjacentShare": 80,
			"es: chronicler.recall.labelShare": 80,
			"es: chronicler.recall.responseTokensPerCandidate": 77,
			"es: claudeResets.autoRedeem5h": 83,
			"es: claudeResets.autoRedeemFable": 76,
			"es: claudeResets.autoRedeemWeekly": 87,
			"es: codexResets.autoRedeemWeekly": 78,
			"es: model.loopGuard.toolCallReminder": 83,
			"es: models.catalogProviderStalenessMinutes": 82,
			"es: models.catalogRefreshCycleMinutes": 79,
			"es: snapcompact.shape": 80,
			"es: speech.voice": 81,
			"es: stt.wake.speechSensitivity": 80,
		};
		const overflow: string[] = [];
		// The selector reserves four columns for its frame, the flat list one for the scrollbar,
		// and the help renderer uses four columns of inset.
		const rowWidth = 80 - 4 - 1;
		const helpWidth = 80 - 4 - 4;
		const { cursor, warningMark } = getSettingsListTheme();
		const warningPrefix = warningMark ? `${warningMark} ` : "";
		// Use real overrides, including fallback entries, so the host produces its localized note.
		const envValues: Record<string, string> = {
			HINDSIGHT_API_TOKEN: "test-token",
			HINDSIGHT_API_URL: "http://localhost:8888",
			HINDSIGHT_AUTO_RECALL: "true",
			HINDSIGHT_AUTO_RETAIN: "true",
			HINDSIGHT_BANK_ID: "test-bank",
			HINDSIGHT_RETAIN_MODE: "full-session",
			HINDSIGHT_SCOPING: "global",
			MNEMOPI_EMBEDDING_INPUT_TYPE: "true",
			MNEMOPI_EMBEDDING_MODEL: "test-model",
			PI_AUTO_QA: "true",
			PI_EDIT_FUZZY: "true",
			PI_EDIT_FUZZY_THRESHOLD: "0.9",
			PI_EDIT_VARIANT: "patch",
			PI_INTENT_TRACING: "true",
			PI_JS: "true",
			PI_MAX_FPS: "30",
			PI_MOTION: "reduced",
			PI_MUSE_STORE_RESPONSES: "true",
			PI_NO_THINKING_LOOP_GUARD: "1",
			PI_PY: "true",
			PI_SPINNER_INTERVAL: "100",
			PI_SPOTLIGHT_EXPERIMENT: "true",
			PI_TINY_DEVICE: "cpu",
			PI_TINY_DTYPE: "q4",
			SEARXNG_ENDPOINT: "http://localhost:8889",
		};
		const saved = Object.entries(envValues).map(([key, value]) => {
			const original = process.env[key];
			process.env[key] = value;
			return { key, original };
		});
		const terminalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		Object.defineProperty(process.stdout, "rows", { configurable: true, value: 24 });
		try {
			for (const locale of i18n.LOCALES) {
				setLocale(locale);
				const host = createSettingsHost(Settings.isolated());
				const { entries } = host;
				const selector = new SettingsSelectorComponent(
					{
						settings: host,
						plugins: createPluginSettingsHost(process.cwd()),
						availableThinkingLevels: [],
						thinkingLevel: undefined,
						availableThemes: ["dark", "light"],
						providers: [],
					},
					{ onChange: () => {}, onCancel: () => {} },
				);
				const defs = new Map(getAllSettingDefs(entries).map(def => [def.path, def]));
				const overrides = i18n.getCatalogOverrides(locale);
				try {
					for (const entry of entries) {
						if (!entry.ui) continue;
						// Hidden controls also carry help; the panel cannot project them into definitions yet.
						const key = `settings.setting.${entry.path}.description`;
						const def = defs.get(entry.path);
						const warning = def?.warning ?? entry.ui.warning;
						const note = entry.descriptionSuffix?.() ?? "";
						const description =
							def?.description ??
							(locale !== "en" && overrides[key] ? t(key, entry.descriptionValues) : entry.ui.description) +
								note;
						const setting = lookup(entry.path);
						if (setting?.envName && !setting.definition.globalOnly) {
							expect(envValues, entry.path).toHaveProperty(setting.envName);
							expect(note, entry.path).toContain(setting.envName);
							expect(description, entry.path).toEndWith(note);
						}
						const help = [
							...(warning ? wrapTextWithAnsi(`${warningPrefix}${warning}`, helpWidth) : []),
							...wrapTextWithAnsi(description, helpWidth),
						];
						const rowId = `${locale}: ${entry.path}`;
						if (def && def.condition?.() !== false && help.some(line => line.trim())) {
							selector.handleNativeEvent({ type: "action", key: "", act: "page", value: def.tab, mods: [] });
							selector.handleNativeEvent({ type: "select", key: "", item: def.path });
							const screen = Bun.stripANSI(selector.render(80).join("\n"));
							if (help.some(line => !screen.includes(line.trim())))
								overflow.push(`${rowId} (${help.length} help rows)`);
						}

						// The flat Settings row shows raw boolean/enum values in English, localized values
						// in other locales. Free text and multi-select summaries have no bounded longest value.
						let values: readonly string[];
						if (def?.type === "boolean") {
							values =
								locale === "en"
									? ["true", "false"]
									: [t("settings.selector.boolean.true"), t("settings.selector.boolean.false")];
						} else if (def?.type === "enum") {
							values = def.values.map(value => localizeSettingOption(def.path, { value, label: value }).label);
						} else if (def?.type === "submenu") {
							values = def.options.map(option => (locale === "en" ? option.value : option.label));
						} else {
							continue;
						}
						const mark = warning && warningMark ? ` ${warningMark}` : "";
						const provenance = def.provenance ? ` ${provenanceGlyph(def.provenance, "unicode")}` : "";
						const label = def.label + provenance + mark;
						const cells = visibleWidth(cursor + label + "  ") + Math.max(0, ...values.map(visibleWidth));
						if (cells > (inheritedFlatRowCells[rowId] ?? rowWidth))
							overflow.push(`${rowId} (${cells} flat-row cells)`);
					}
				} finally {
					selector.dispose();
				}
			}
		} finally {
			if (terminalRows) Object.defineProperty(process.stdout, "rows", terminalRows);
			else Reflect.deleteProperty(process.stdout, "rows");
			for (const { key, original } of saved) {
				if (original === undefined) delete process.env[key];
				else process.env[key] = original;
			}
		}
		expect(overflow).toEqual([]);
	});

	test("localizes the empty error fallback without translating provider error text", () => {
		setLocale("es");
		expect(sanitizeErrorLine("  ")).toBe("Error desconocido");
		expect(sanitizeErrorLine("Provider timeout 42")).toBe("Provider timeout 42");
	});
});
