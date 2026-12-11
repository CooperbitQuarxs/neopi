import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { beforeAll, describe, expect, it, beforeEach, afterEach } from "bun:test";
import { PluginSelectorComponent } from "../src/overlays/plugin-selector";
import { initTheme } from "../src/theme/theme";

beforeAll(async () => {
	await initTheme(false);
});

function make(mode: "install" | "uninstall") {
	const selected: string[] = [];
	const selector = new PluginSelectorComponent(mode, { onSelect: name => selected.push(name), onCancel: () => {} });
	selector.setPlugins(
		1,
		[
			{ plugin: { name: "alpha", description: "First plugin" }, marketplace: "shop", scope: "user" },
			{ plugin: { name: "beta", description: "Second plugin" }, marketplace: "shop", scope: "user" },
		],
		new Set(),
	);
	return { selector, list: selector.getSelectList(), selected };
}

describe("plugin picker activation policy", () => {
	it("never uninstalls on normal Space, including when the child list owns focus", () => {
		const { list, selected } = make("uninstall");
		list.handleInput(" ");
		expect(selected).toEqual([]);
		list.handleInput("\r");
		expect(selected).toEqual(["alpha"]);
	});

	it("keeps Space literal in an uninstall filter", () => {
		const { list, selected } = make("uninstall");
		list.handleInput("/");
		for (const char of "alpha ") list.handleInput(char);
		expect(list.navigationState()).toMatchObject({ filterDraft: "alpha ", filterFocused: true });
		expect(selected).toEqual([]);
		list.handleInput("\x1b");
		expect(list.navigationState()).toMatchObject({ filterDraft: "alpha ", filterFocused: true });
		list.handleInput("\x1b");
		expect(list.filterFocused).toBe(false);
		list.handleInput(" ");
		expect(selected).toEqual([]);
	});

	it("cancels a pending g prefix when destructive Space is ignored", () => {
		const { list, selected } = make("uninstall");
		list.handleInput("G");
		list.handleInput("g");
		list.handleInput(" ");
		list.handleInput("g");
		expect(list.getSelectedItem()?.value).toBe("beta@shop#user");
		list.handleInput("g");
		expect(list.getSelectedItem()?.value).toBe("alpha@shop#user");
		expect(selected).toEqual([]);
	});

	it("retains nondestructive Space selection for installation", () => {
		const { list, selected } = make("install");
		list.handleInput(" ");
		expect(selected).toEqual(["alpha"]);
	});

	it("names native uninstall explicitly and still requires confirmation", () => {
		const { selector, selected } = make("uninstall");
		const root = selector.describe({
			cols: 100,
			dark: true,
			reduceMotion: false,
			supports: () => true,
			feature: () => true,
		});
		expect(root?.c?.[0]).toMatchObject({ k: "picker", p: { actions: [{ label: "Uninstall" }, { label: "Close" }] } });
		selector.handleNativeEvent({ type: "action", key: "^picker", act: "confirm", mods: [] });
		expect(selected).toEqual(["alpha"]);
	});

	it("renders acquisition guidance instead of uninstalling a placeholder or stale search result", () => {
		const { selector, list, selected } = make("uninstall");
		const cx = { cols: 100, dark: true, reduceMotion: false, supports: () => true, feature: () => true };
		list.setFilter("zzzzz");
		expect(Bun.stripANSI(selector.render(100).join("\n"))).toContain("Press Esc to clear the search");
		expect(selector.describe(cx)?.c?.[0]).toMatchObject({ p: { items: [], actions: [{ id: "close" }] } });
		selector.handleNativeEvent({ type: "action", key: "^picker", act: "confirm", mods: [] });
		list.handleInput("\r");
		expect(selected).toEqual([]);

		selector.setPlugins(1, [], new Set());
		const output = Bun.stripANSI(selector.render(100).join("\n"));
		expect(output).toContain("No plugins installed yet. Use /marketplace install");
		expect(output).not.toContain("Add a marketplace");
		expect(selector.describe(cx)?.c?.[0]).toMatchObject({
			p: { items: [], empty: "No plugins installed yet. Use /marketplace install to browse and install one." },
		});
	});

	it("separates catalog loading, load errors and a missing marketplace", () => {
		const selector = new PluginSelectorComponent("install", { onSelect: () => {}, onCancel: () => {} });
		const cx = { cols: 100, dark: true, reduceMotion: false, supports: () => true, feature: () => true };
		expect(Bun.stripANSI(selector.render(100).join("\n"))).toContain("Loading plugins");
		expect(selector.describe(cx)?.c?.[0]).toMatchObject({ p: { state: "loading" } });

		selector.setLoadError("catalog cannot be read");
		expect(Bun.stripANSI(selector.render(100).join("\n"))).toContain("Error: catalog cannot be read");
		expect(selector.describe(cx)?.c?.[0]).toMatchObject({
			p: { state: "error", message: "Error: catalog cannot be read" },
		});

		selector.setPlugins(0, [], new Set());
		expect(Bun.stripANSI(selector.render(100).join("\n"))).toContain("Unavailable: Add a marketplace first");
		expect(selector.describe(cx)?.c?.[0]).toMatchObject({
			p: { empty: "Unavailable: Add a marketplace first: /marketplace add <source>" },
		});
	});
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
