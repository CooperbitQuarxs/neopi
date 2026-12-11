import { afterEach, describe, expect, test, vi } from "bun:test";
import * as i18n from "@oh-my-pi/pi-utils/i18n";
import { getCatalog, getLocale, setLocale, t } from "@oh-my-pi/pi-utils/i18n";
import { sanitizeErrorLine } from "@oh-my-pi/pi-tui/chrome/error-block";
import { getSettingDef, type SettingsDisplayEntry } from "@oh-my-pi/pi-tui/overlays/settings-defs";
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
		expect(english?.description).toContain("local text-file reads early");
		expect(english?.description).toContain("No early writes, network requests or subagent launches");

		setLocale("es");
		const spanish = getSettingDef(entries, path);
		expect(spanish?.description).toContain("lecturas de archivos de texto locales");
		expect(spanish?.description).toContain(
			"no adelanta escrituras, solicitudes de red ni lanzamientos de subagentes",
		);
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

	test("localizes the empty error fallback without translating provider error text", () => {
		setLocale("es");
		expect(sanitizeErrorLine("  ")).toBe("Error desconocido");
		expect(sanitizeErrorLine("Provider timeout 42")).toBe("Provider timeout 42");
	});
});
