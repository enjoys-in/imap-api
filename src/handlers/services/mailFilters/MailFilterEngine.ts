import { Logging } from "@/logs";
import { formatImapError } from "../../helpers/error.helper";
import { getAuthenticatedImapService } from "../../helpers/session.helper";
import { mailboxStorageService } from "../MailboxStorageService";
import { type ArrivalEvent, messageSyncService } from "../MessageSyncService";
import { vacationSenderService } from "../VacationSenderService";
import imapBaseService from "../imapBaseService";
import { filterSettingsStore } from "./FilterSettingsStore";
import { executePlans } from "./filterExecutor";
import { type FilterPlan, hasActiveFilters, planFor } from "./filterPlan";
import { fetchFilterMessages, knownSenders } from "./filterSources";
import type { FilterMessage } from "./filterTypes";

/**
 * Server-side mail filters. Every INBOX sync that finds new mail (open
 * stream, folder watcher, push/vacation watchers, MailFilterWatcher)
 * reports it through MessageSyncService.onArrivals; this applies muted
 * conversations, junk lists, the sender screener and rules to it.
 *
 * A per-account high-water mark (user_settings "filter_state") makes sure
 * each UID is handled at most once: it is advanced before acting.
 */

const INBOX = "INBOX";
const CHUNK = 100;

/** MAIL_FILTERS_SERVER=false turns server-side filtering off (the web app then filters itself). */
export function serverFiltersEnabled(): boolean {
	const raw = (process.env.MAIL_FILTERS_SERVER ?? "").trim().toLowerCase();
	return !["0", "false", "off", "no"].includes(raw);
}

export class MailFilterEngine {
	private readonly queues = new Map<number, Promise<void>>();

	/** Arrival hook: queues the event behind earlier ones for the same account. */
	onArrivals(event: ArrivalEvent): Promise<void> {
		if (!serverFiltersEnabled() || event.path.toUpperCase() !== INBOX) {
			return Promise.resolve();
		}
		const previous = this.queues.get(event.connectionId) ?? Promise.resolve();
		const run = previous
			.then(() => this.process(event))
			.catch((error) => {
				Logging.dev(
					`[MailFilters] ${event.connectionId}: ${formatImapError(error)}`,
					"error",
				);
			});
		this.queues.set(event.connectionId, run);
		void run.then(() => {
			if (this.queues.get(event.connectionId) === run)
				this.queues.delete(event.connectionId);
		});
		return run;
	}

	settled(connectionId: number): Promise<void> {
		return this.queues.get(connectionId) ?? Promise.resolve();
	}

	private async claim(event: ArrivalEvent): Promise<number[]> {
		const mark = await filterSettingsStore.readMark(event.connectionId);
		const highest = Math.max(...event.uids);
		if (!mark || mark.uidValidity !== event.uidValidity) {
			// No baseline for this epoch: start one, touch nothing.
			await filterSettingsStore.writeMark(event.connectionId, {
				uidValidity: event.uidValidity,
				lastUid: highest,
			});
			return [];
		}
		const fresh = event.uids
			.filter((uid) => uid > mark.lastUid)
			.sort((a, b) => a - b);
		if (fresh.length) {
			await filterSettingsStore.writeMark(event.connectionId, {
				uidValidity: mark.uidValidity,
				lastUid: Math.max(mark.lastUid, highest),
			});
		}
		return fresh;
	}

	private async process(event: ArrivalEvent): Promise<void> {
		const { connectionId } = event;
		const settings = await filterSettingsStore.load(connectionId);
		if (!Object.values(settings.stored).some(Boolean)) return;
		const uids = await this.claim(event);
		if (uids.length === 0 || !hasActiveFilters(settings)) return;

		const user = await imapBaseService.getUserById(connectionId);
		if (!user) return;
		const email = user.imap_username;
		const imap = await getAuthenticatedImapService(email, connectionId);
		const inbox = await mailboxStorageService.getMailboxByPath(
			connectionId,
			event.path,
		);
		const accountId = `acc-${connectionId}`;
		const autoReplyOn =
			settings.rules.some((rule) => rule.enabled && rule.onlyWhenAutoReply) &&
			(await vacationSenderService.isActive(email));

		for (let i = 0; i < uids.length; i += CHUNK) {
			const batch = uids.slice(i, i + CHUNK);
			const messages = await fetchFilterMessages(imap, event.path, batch);
			const plans = await this.plan(messages, settings, {
				connectionId,
				inboxId: inbox?.id ?? null,
				accountId,
				autoReplyOn,
				batch,
			});
			await this.hold(
				connectionId,
				inbox?.id ?? null,
				accountId,
				messages,
				plans,
			);
			const acting = plans.filter((plan) => plan.actions.length > 0);
			if (acting.length === 0) continue;
			const summary = await executePlans(
				{ imap, email, connectionId, path: event.path },
				acting,
			);
			Logging.dev(
				`[MailFilters] ${connectionId}: ${acting.length} filtered (${acting
					.map(
						(p) =>
							`${p.uid}:${p.step}${p.rules.length ? `[${p.rules.join("|")}]` : ""}`,
					)
					.join(
						", ",
					)}); read ${summary.read}, flagged ${summary.flagged}, moved ${summary.moved}, sent ${summary.sent}, skipped ${summary.skipped}`,
			);
		}
	}

	private async plan(
		messages: FilterMessage[],
		settings: Awaited<ReturnType<typeof filterSettingsStore.load>>,
		ctx: {
			connectionId: number;
			inboxId: number | null;
			accountId: string;
			autoReplyOn: boolean;
			batch: number[];
		},
	): Promise<FilterPlan[]> {
		const known = new Set(settings.screener.decided);
		if (settings.screener.enabled) {
			const senders = [
				...new Set(
					messages.map((m) => m.fromAddress.toLowerCase()).filter(Boolean),
				),
			].filter((address) => !known.has(address));
			const found = await knownSenders(
				ctx.connectionId,
				ctx.inboxId,
				ctx.batch,
				senders,
			);
			for (const address of found) known.add(address);
		}
		return messages.map((message) =>
			planFor(message, settings, {
				accountId: ctx.accountId,
				autoReplyOn: ctx.autoReplyOn,
				known,
			}),
		);
	}

	private async hold(
		connectionId: number,
		inboxId: number | null,
		accountId: string,
		messages: FilterMessage[],
		plans: FilterPlan[],
	): Promise<void> {
		const held = plans.filter((plan) => plan.hold);
		if (held.length === 0) return;
		const byUid = new Map(messages.map((m) => [m.uid, m]));
		const entries = held.flatMap((plan) => {
			const message = byUid.get(plan.uid);
			if (!message) return [];
			return [
				{
					address: message.fromAddress.toLowerCase(),
					name: message.fromName,
					message: {
						id: `msg-${message.uid}`,
						folderId: inboxId ? `fld-${inboxId}` : "fld-inbox",
						accountId,
						subject: message.subject || "(No subject)",
						date: message.date,
					},
				},
			];
		});
		await filterSettingsStore.hold(connectionId, entries);
		Logging.dev(
			`[MailFilters] ${connectionId}: screener held ${entries.length}`,
		);
	}
}

export const mailFilterEngine = new MailFilterEngine();

messageSyncService.onArrivals((event) => mailFilterEngine.onArrivals(event));
vacationSenderService.afterRules((connectionId) =>
	mailFilterEngine.settled(connectionId),
);
