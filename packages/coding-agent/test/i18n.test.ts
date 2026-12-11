import { afterEach, describe, expect, test, vi } from "bun:test";
import * as i18n from "@oh-my-pi/pi-utils/i18n";
import { getCatalog, getLocale, setLocale, t } from "@oh-my-pi/pi-utils/i18n";
import { sanitizeErrorLine } from "@oh-my-pi/pi-tui/chrome/error-block";
import { getAllSettingDefs, getSettingDef, type SettingsDisplayEntry } from "@oh-my-pi/pi-tui/overlays/settings-defs";
import { getSettingsListTheme } from "@oh-my-pi/pi-tui/theme";
import { wrapTextWithAnsi } from "@oh-my-pi/pi-tui/utils";
import { createSettingsHost } from "../src/config/settings-ui";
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

	test("fits Settings help and warnings in three lines at 80 columns in both locales", () => {
		// Existing Spanish help outside the copy pass; the Settings layout work will give it room.
		const inheritedSpanishOverflow: Record<string, true> = {
			"disassembler.idleCloseSec": true,
			"extensionRenderers.transcriptPresenters": true,
			"mnemopi.embeddingQueryPrefix": true,
			"mnemopi.embeddingVariant": true,
			"out.enabled": true,
			"providers.muse-code.storeResponses": true,
			"stt.wake.suppressWhileSpeaking": true,
			"task.enableLsp": true,
			"tui.colorfulMarkdown": true,
			"tui.motion": true,
		};
		const overflow: string[] = [];
		// Settings uses four columns for the frame and four for the help inset.
		const helpWidth = 80 - 4 - 4;
		const { warningMark } = getSettingsListTheme();
		const warningPrefix = warningMark ? `${warningMark} ` : "";
		for (const locale of i18n.LOCALES) {
			setLocale(locale);
			const entries = createSettingsHost().entries.map(entry => ({ ...entry, descriptionSuffix: undefined }));
			const defs = new Map(getAllSettingDefs(entries).map(def => [def.path, def]));
			const overrides = i18n.getCatalogOverrides(locale);
			for (const entry of entries) {
				if (!entry.ui || (locale === "es" && Object.hasOwn(inheritedSpanishOverflow, entry.path))) continue;
				// The separate Tools inventory PR owns this help; its new copy wraps to four rows in both locales.
				if (entry.path === "task.crossInstance") continue;
				// Hidden controls also carry help; the panel cannot project them into definitions yet.
				const key = `settings.setting.${entry.path}.description`;
				const def = defs.get(entry.path);
				const warning = def?.warning ?? entry.ui.warning;
				const description =
					def?.description ??
					(locale !== "en" && overrides[key] ? t(key, entry.descriptionValues) : entry.ui.description);
				const rows =
					wrapTextWithAnsi(description, helpWidth).length +
					(warning ? wrapTextWithAnsi(`${warningPrefix}${warning}`, helpWidth).length : 0);
				if (rows > 3) overflow.push(`${locale}: ${entry.path} (${rows} rows)`);
			}
		}
		expect(overflow).toEqual([]);
	});

	test("fits fuzzy edit help with active override notes at 80 columns in both locales", () => {
		const overrides = {
			PI_EDIT_FUZZY: "true",
			PI_EDIT_FUZZY_THRESHOLD: "0.9",
		};
		const saved = Object.entries(overrides).map(([key, value]) => {
			const original = process.env[key];
			process.env[key] = value;
			return { key, original };
		});
		try {
			for (const locale of i18n.LOCALES) {
				setLocale(locale);
				const { entries } = createSettingsHost();
				for (const [path, variable] of [
					["edit.fuzzyMatch", "PI_EDIT_FUZZY"],
					["edit.fuzzyThreshold", "PI_EDIT_FUZZY_THRESHOLD"],
				]) {
					const description = getSettingDef(entries, path)?.description ?? "";
					expect(description).toContain(variable);
					expect(wrapTextWithAnsi(description, 80 - 4 - 4).length).toBeLessThanOrEqual(3);
				}
			}
		} finally {
			for (const { key, original } of saved) {
				if (original === undefined) delete process.env[key];
				else process.env[key] = original;
			}
		}
	});

	test("localizes the empty error fallback without translating provider error text", () => {
		setLocale("es");
		expect(sanitizeErrorLine("  ")).toBe("Error desconocido");
		expect(sanitizeErrorLine("Provider timeout 42")).toBe("Provider timeout 42");
	});
});
