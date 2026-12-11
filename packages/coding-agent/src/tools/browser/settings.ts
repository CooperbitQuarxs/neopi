/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { APP_NAME, PRODUCT_NAME } from "@oh-my-pi/pi-utils";
import { register } from "../../config/registry";

/** Unset or 0 leaves screenshots at upstream's model-aware size; a positive integer caps them. */
function validateScreenshotDimension(value: unknown, setting: string): void {
	if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) {
		throw new Error(`${setting} must be a non-negative integer (0 or unset = no cap)`);
	}
}

export const cfgBrowserEnabled = register({
	id: "browser.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Browser",
		description: "Enable the browser eval prelude for scripted browser automation",
	},
});

export const cfgBrowserCdpUrl = register({
	id: "browser.cdpUrl",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser CDP URL",
		description:
			"Connect to an existing browser’s HTTP CDP discovery endpoint instead of launching one. A browser explicitly chosen for the call takes precedence.",
	},
});

export const cfgBrowserRelay = register({
	id: "browser.relay",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Relay",
		description: `Use tabs in your existing Chrome profile for browser tools instead of a separate browser. Install the relay extension first with ${APP_NAME} browser-relay install. This can include tabs you are signed into. The relay takes priority over the default CDP URL; subagents must request it explicitly. PI_BROWSER_RELAY can override the switch.`,
	},
});

export const cfgBrowserRelayUrl = register({
	id: "browser.relayUrl",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Relay URL",
		description: `${PRODUCT_NAME} browser relay endpoint (default http://127.0.0.1:9224).`,
	},
});

export const cfgBrowserHeadless = register({
	id: "browser.headless",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Headless Browser",
		description:
			"Use a browser without a visible window. When you turn this off, window support depends on the engine and platform; Chromium changes mode on its next open.",
	},
});

export const cfgBrowserCmux = register({
	id: "browser.cmux",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "cmux Browser",
		description:
			"Use cmux WKWebView surfaces for browser automation when a cmux socket is available (not for subagents). Set PI_BROWSER_CMUX=0 or PI_BROWSER_CMUX=1 to override.",
	},
});

export const cfgBrowserTern = register({
	id: "browser.tern",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Tern Browser",
		description: `Inside Tern, open browser-tool tabs beside your ${PRODUCT_NAME} pane. If Tern cannot host a new tab, NeoPi uses its own browser. An explicit browser choice, relay or CDP URL takes priority. Subagents do not use Tern automatically. PI_BROWSER_TERN can override this setting. An explicitly selected Tern block has no fallback.`,
	},
});

export const cfgBrowserWebKit = register({
	id: "browser.webkit",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "WebKit Browser",
		description: `Prefer ${PRODUCT_NAME}’s WebKit browser to its managed Chromium for its own new tabs. NeoPi falls back to Chromium when WebKit cannot open a tab or show the requested window, or lacks a required capability. An explicit Chromium choice overrides this for one open; PI_BROWSER_WEBKIT can override the setting.`,
	},
});

export const cfgBrowserWebKitPath = register({
	id: "browser.webkitPath",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser WebKit Path",
		description: `Location of ${PRODUCT_NAME}’s WebKit engine: choose its executable or ABKit installation folder. Leave blank to use the installed engine. PI_BROWSER_WEBKIT_PATH can override this path.`,
	},
});

export const cfgBrowserFreezeOnTurnEnd = register({
	id: "browser.freezeOnTurnEnd",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Freeze Browser Tabs On Turn End",
		description: `Pause ${PRODUCT_NAME}’s own headless Chromium tabs after a turn so idle pages use less CPU. Tabs resume on use; pass persist:true when opening a tab to opt it out. This does not freeze relay tabs.`,
	},
});

export const cfgBrowserIdleCloseSec = register({
	id: "browser.idleCloseSec",
	type: "number",
	default: 1800,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Idle Close Timeout",
		description: `Close idle ${PRODUCT_NAME}-owned headless tabs and Tern picture-in-pictures after this many seconds. Zero disables idle cleanup; session disposal still closes them. Relay and externally attached tabs are not closed.`,
		options: [
			{ value: "0", label: "Never" },
			{ value: "900", label: "15 minutes" },
			{ value: "1800", label: "30 minutes" },
			{ value: "3600", label: "1 hour" },
		],
	},
});

export const cfgBrowserScreenshotMaxWidth = register({
	id: "browser.screenshotMaxWidth",
	type: "number",
	default: undefined,
	validate: value => validateScreenshotDimension(value, "browser.screenshotMaxWidth"),
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Screenshot Width",
		description:
			"Limit the width in pixels of browser images sent to the model. Smaller images can lose fine detail. Unset or 0 uses normal sizing; explicitly saved full-size files are unchanged. This also sets the width for image comparisons in Chromium and cmux, but Tern comparisons use a fixed size.",
	},
});

export const cfgBrowserScreenshotMaxHeight = register({
	id: "browser.screenshotMaxHeight",
	type: "number",
	default: undefined,
	validate: value => validateScreenshotDimension(value, "browser.screenshotMaxHeight"),
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Screenshot Height",
		description:
			"Limit the height in pixels of browser images sent to the model. Smaller images can lose fine detail. Unset or 0 uses normal sizing; explicitly saved full-size files are unchanged. This also sets the height for image comparisons in Chromium and cmux, but Tern comparisons use a fixed size.",
	},
});

export const cfgBrowserScreenshotDir = register({
	id: "browser.screenshotDir",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Screenshot Directory",
		description:
			"Directory to save screenshots. If unset, screenshots go to a temp file. Supports ~. Examples: ~/Downloads, ~/Desktop, /sdcard/Download (Android)",
	},
});
