import { register, type ScopeLike } from "../config/registry";

const WAKE_EVENTS = [
	["asyncJobs", "Background Job Results"],
	["subagents", "Subagent Results"],
	["advisors", "Advisor Messages"],
	["irc", "IRC Messages"],
	["launches", "Launch Completions"],
	["notices", "Other Background Notices"],
] as const;

export type AgentWakeEvent = (typeof WAKE_EVENTS)[number][0];
type AgentWakeChoice = AgentWakeEvent | `afterInterrupt.${AgentWakeEvent}`;

const wakeChoices: { value: AgentWakeChoice; label: string }[] = WAKE_EVENTS.flatMap(([event, label]) => [
	{ value: event, label },
	{ value: `afterInterrupt.${event}`, label: `${label} After Ctrl+C` },
]);

export const cfgAgentWake = register({
	id: "notifyAgent.when",
	type: "array",
	default: [...WAKE_EVENTS.map(([event]) => event), "afterInterrupt.irc"] as AgentWakeChoice[],
	items: { values: wakeChoices.map(({ value }) => value), label: "agent wake event" },
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Notify Agent When...",
		description:
			"Choose what may wake an idle main agent, separately for normal inactivity and after a manual stop. Unchecked events can still reach its context; advisor rules still apply.",
		options: wakeChoices,
	},
});

/** Wake eligibility is separate from the event's normal delivery, including into an active turn. */
export function canWakeAgent(settings: ScopeLike | undefined, event: AgentWakeEvent, afterInterrupt: boolean): boolean {
	const choices = settings ? cfgAgentWake.get(settings) : cfgAgentWake.default;
	return choices.includes(afterInterrupt ? `afterInterrupt.${event}` : event);
}
