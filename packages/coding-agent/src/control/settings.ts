/**
 * Control-socket settings (issue #171).
 *
 * `control.enabled` publishes the socket. `control.approvals` (default off)
 * lets a control connection settle tool approvals; the pane's human owns them
 * otherwise. `control.secretInput` (default off) gates secret login prompts.
 */
import { register } from "../config/registry";

export const cfgControlEnabled = register({
	id: "control.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Control",
		label: "Control socket",
		description:
			"Allow another local NeoPi client to control this session. NeoPi reads this when it starts; --no-control-socket can override it.",
	},
});

export const cfgControlApprovals = register({
	id: "control.approvals",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Control",
		label: "Control approvals",
		description:
			"Let a connected control client answer tool approval prompts or change protected approval settings. Turning this off does not change automatic tool approval rules.",
	},
});

export const cfgControlSecretInput = register({
	id: "control.secretInput",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Control",
		label: "Control secret input",
		description:
			"Let a connected control client read credential settings and answer login prompts that ask for secrets. Leave off to deny those actions to control clients.",
	},
});

/** Settings a control client must not weaken unless control.approvals is already on. */
export const APPROVAL_GATED_SETTINGS: readonly string[] = [
	"tools.approvalMode",
	"tools.approval",
	"control.approvals",
	"control.secretInput",
];
