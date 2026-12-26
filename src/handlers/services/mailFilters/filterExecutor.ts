import { Logging } from "@/logs";
import { formatImapError } from "../../helpers/error.helper";
import { pickMailbox } from "../../helpers/mailbox.resolver";
import type { ImapService } from "../ImapService";
import { mailboxStorageService } from "../MailboxStorageService";
import { messageMutationService } from "../MessageMutationService";
import { runOutbound } from "./filterOutbound";
import type { FilterPlan } from "./filterPlan";
import { REMOVING_ACTIONS, type RuleAction } from "./filterTypes";

/**
 * Applies filter plans to one folder with the same IMAP helpers the web
 * app's move/flag endpoints use, then settles storage and open streams.
 * Flags first (the message keeps its UID), then the first moving action.
 */

const FLAGGED = ["\\Flagged"];

export interface ExecutionContext {
	imap: ImapService;
	email: string;
	connectionId: number;
	path: string;
}

export interface ExecutionSummary {
	read: number;
	flagged: number;
	moved: number;
	skipped: number;
	sent: number;
}

type Rows = Awaited<ReturnType<typeof mailboxStorageService.getMailboxes>>;

const SPECIAL_TARGET: Partial<Record<RuleAction["type"], string>> = {
	archive: "Archive",
	junk: "Junk",
	delete: "Trash",
};

/** Target folder path, or null when the account has no such folder. */
function targetPath(
	action: RuleAction,
	rows: Rows,
	source: string,
): string | null {
	const wanted = SPECIAL_TARGET[action.type] ?? action.folderId;
	if (!wanted) return null;
	const resolved = pickMailbox(wanted, rows);
	if (!resolved.id || resolved.path === source) return null;
	return resolved.path;
}

async function step(
	label: string,
	ctx: ExecutionContext,
	run: () => Promise<unknown>,
) {
	try {
		await run();
		return true;
	} catch (error) {
		Logging.dev(
			`[MailFilters] ${ctx.connectionId}: ${label} failed: ${formatImapError(error)}`,
			"error",
		);
		return false;
	}
}

export async function executePlans(
	ctx: ExecutionContext,
	plans: FilterPlan[],
): Promise<ExecutionSummary> {
	const summary: ExecutionSummary = {
		read: 0,
		flagged: 0,
		moved: 0,
		skipped: 0,
		sent: 0,
	};
	const { imap, path } = ctx;
	const mutation = {
		imap,
		userEmail: ctx.email,
		connectionId: ctx.connectionId,
	};
	const rows = await mailboxStorageService.getMailboxes(ctx.connectionId);

	const undelivered = new Set<number>();
	for (const plan of plans) {
		if (plan.outbound.length === 0) continue;
		const outcome = await runOutbound(ctx, plan);
		summary.sent += outcome.sent;
		if (outcome.failed > 0) undelivered.add(plan.uid);
	}

	const read = plans
		.filter((p) => p.actions.some((a) => a.type === "markRead"))
		.filter((p) => !undelivered.has(p.uid))
		.map((p) => p.uid);
	const flag = plans
		.filter((p) => p.actions.some((a) => a.type === "flag"))
		.map((p) => p.uid);
	const moves = new Map<string, number[]>();
	for (const plan of plans) {
		const removing = plan.actions.find((a) => REMOVING_ACTIONS.has(a.type));
		if (!removing) continue;
		if (undelivered.has(plan.uid)) {
			summary.skipped++;
			continue;
		}
		const target = targetPath(removing, rows, path);
		if (!target) {
			summary.skipped++;
			Logging.dev(
				`[MailFilters] ${ctx.connectionId}: no folder for "${removing.type}" on UID ${plan.uid}, left in ${path}`,
				"notice",
			);
			continue;
		}
		moves.set(target, [...(moves.get(target) ?? []), plan.uid]);
	}

	if (
		read.length &&
		(await step("mark read", ctx, () => imap.markAsRead(read, path)))
	) {
		summary.read = read.length;
	}
	if (
		flag.length &&
		(await step("flag", ctx, () => imap.setCustomFlags(flag, FLAGGED, path)))
	) {
		summary.flagged = flag.length;
	}
	const touched = [...new Set([...read, ...flag])];
	if (touched.length) {
		await step("settle flags", ctx, () =>
			messageMutationService.settle(mutation, {
				reason: "flags",
				source: { path, flagged: touched },
			}),
		);
	}

	for (const [target, uids] of moves) {
		const moved = await step(`move to ${target}`, ctx, () =>
			imap.moveMessage(uids, path, target),
		);
		if (!moved) continue;
		summary.moved += uids.length;
		await step("settle move", ctx, () =>
			messageMutationService.settle(mutation, {
				reason: "move",
				source: { path, removed: uids },
				target: { path: target, count: uids.length },
			}),
		);
	}
	return summary;
}
