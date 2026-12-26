import {
	actionsFor,
	conversationKeys,
	isMuted,
	junkVerdict,
} from "./filterMatchers";
import {
	type FilterMessage,
	type FilterSettings,
	OUTBOUND_ACTIONS,
	type RuleAction,
} from "./filterTypes";

/**
 * What happens to one new INBOX message, in the web app's order: muted
 * conversation → junk lists → first-time sender screener → rules.
 */

export type FilterStep = "muted" | "junk" | "screener" | "rules";

export interface FilterPlan {
	uid: number;
	step: FilterStep | null;
	actions: RuleAction[];
	/** Held by the screener: recorded in its queue, not moved. */
	hold: boolean;
	/** Names of the rules that matched. */
	rules: string[];
	outbound: OutboundStep[];
}

export interface OutboundStep {
	ruleId: string;
	ruleName: string;
	action: RuleAction;
}

export interface PlanContext {
	/** `acc-<connection id>`, compared with a rule's accountId. */
	accountId: string;
	/** Senders seen before: decided, earlier mail from them, or mail sent to them. */
	known: ReadonlySet<string>;
	autoReplyOn: boolean;
}

export function hasActiveFilters(settings: FilterSettings): boolean {
	const { junk } = settings;
	return (
		settings.rules.some((rule) => rule.enabled) ||
		junk.blockedSenders.length > 0 ||
		junk.safeSendersOnly ||
		settings.screener.enabled ||
		settings.muted.length > 0
	);
}

export function planFor(
	message: FilterMessage,
	settings: FilterSettings,
	ctx: PlanContext,
): FilterPlan {
	const plan: FilterPlan = {
		uid: message.uid,
		step: null,
		actions: [],
		hold: false,
		rules: [],
		outbound: [],
	};
	const sender = message.fromAddress.trim().toLowerCase();

	if (isMuted(settings.muted, conversationKeys(message))) {
		return {
			...plan,
			step: "muted",
			actions: [{ type: "markRead" }, { type: "archive" }],
		};
	}

	const verdict = junkVerdict(sender, settings.junk);
	if (verdict === "blocked" || verdict === "notSafeListed") {
		const type = settings.junk.blockedAction === "delete" ? "delete" : "junk";
		return { ...plan, step: "junk", actions: [{ type }] };
	}

	const { screener } = settings;
	const queued = screener.queue.some((entry) => entry.address === sender);
	if (
		screener.enabled &&
		verdict !== "safe" &&
		sender &&
		(queued || !ctx.known.has(sender))
	) {
		return { ...plan, step: "screener", hold: true };
	}

	const enabled = settings.rules.filter((rule) => rule.enabled);
	const matched = actionsFor(enabled, {
		...message,
		accountId: ctx.accountId,
		autoReplyOn: ctx.autoReplyOn,
	});
	if (matched.length > 0) {
		return {
			...plan,
			step: "rules",
			actions: matched.flatMap((m) => m.actions),
			rules: matched.map((m) => m.rule.name),
			outbound: matched.flatMap(({ rule, actions }) =>
				actions
					.filter((action) => OUTBOUND_ACTIONS.has(action.type))
					.map((action) => ({
						ruleId: rule.id,
						ruleName: rule.name,
						action,
					})),
			),
		};
	}
	return plan;
}
