import { MailboxEntity, MessageEntity } from "@/factory/entities";
import { AutomaticReplyEntity } from "@/factory/entities/auto_reply.entity";
import { InjectRepository } from "@/factory/typeorm";
import { Logging } from "@/logs";
import { AppEvents } from "@/utils/services/Events";
import type { FetchMessageObject } from "imapflow";
import { imapCache } from "../cache/ImapCacheService";
import { formatImapError } from "../helpers/error.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import { createSmtpTransport } from "../helpers/smtp.helper";
import type { ImapService } from "./ImapService";
import { mailboxStorageService } from "./MailboxStorageService";
import { type ArrivalEvent, messageSyncService } from "./MessageSyncService";
import { streamPresence } from "./StreamPresence";
import { announceSync } from "./SyncAnnouncer";
import { folderDiffers } from "./folderDiff";
import imapBaseService from "./imapBaseService";

export interface InboundEmailContext {
	fromAddress: string;
	toAddress?: string;
	/** Every To address; when present it replaces the single toAddress. */
	toAddresses?: string[];
	ccAddresses?: string[];
	/** Envelope sender from the Return-Path header, without angle brackets. */
	returnPath?: string | null;
	subject: string;
	messageId?: string;
	headers?: Record<string, string | string[] | undefined>;
}

export type HeaderMap = Record<string, string | string[] | undefined>;

const INBOX = "INBOX";
/** Mail older than this (by INTERNALDATE) is never answered, e.g. messages moved into INBOX. */
const MAX_MESSAGE_AGE_MS = 24 * 60 * 60 * 1000;
/** How long a message stays marked as handled, so other sync paths skip it. */
const HANDLED_TTL_SECONDS = 7 * 86400;
const RECENT_SCAN = 10;
const MIN_WATCH_MS = 10_000;
const DEFAULT_WATCH_MS = 60_000;

const EMAIL_PATTERN = /[^\s<>(),;:"']+@[^\s<>(),;:"']+/g;

export const emailsIn = (
	value: string | string[] | undefined | null,
): string[] => {
	const text = Array.isArray(value) ? value.join(",") : (value ?? "");
	return (text.match(EMAIL_PATTERN) ?? []).map((email) => email.toLowerCase());
};

const domainOf = (email: string) =>
	email.slice(email.lastIndexOf("@") + 1).toLowerCase();

export function parseHeaderBlock(raw: Buffer | string | undefined): HeaderMap {
	const headers: HeaderMap = {};
	if (!raw) {
		return headers;
	}
	const text = (Buffer.isBuffer(raw) ? raw.toString("utf8") : raw).replace(
		/\r?\n[ \t]+/g,
		" ",
	);
	for (const line of text.split(/\r?\n/)) {
		const colon = line.indexOf(":");
		if (colon <= 0) {
			continue;
		}
		const name = line.slice(0, colon).trim().toLowerCase();
		const value = line.slice(colon + 1).trim();
		const existing = headers[name];
		headers[name] =
			existing === undefined
				? value
				: Array.isArray(existing)
					? [...existing, value]
					: [existing, value];
	}
	return headers;
}

function watchInterval(): number {
	const raw = process.env.VACATION_WATCH_INTERVAL_MS;
	if (raw === undefined || raw.trim() === "") {
		return DEFAULT_WATCH_MS;
	}
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) {
		return 0;
	}
	return Math.max(MIN_WATCH_MS, value);
}

/** Offset of `timeZone` from UTC at `date`, in ms. Throws on an unknown zone. */
function zoneOffsetMs(date: Date, timeZone: string): number {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	}).formatToParts(date);
	const get = (type: string) =>
		Number(parts.find((part) => part.type === type)?.value);
	const wall = Date.UTC(
		get("year"),
		get("month") - 1,
		get("day"),
		get("hour"),
		get("minute"),
		get("second"),
	);
	return wall - Math.floor(date.getTime() / 1000) * 1000;
}

/**
 * Turn a schedule value into an instant. A value with an explicit offset
 * ("...Z", "+05:30") is taken as is; a bare wall-clock time ("2026-12-24T09:00")
 * is read in the responder's time zone, not the server's.
 */
export function scheduleInstant(value: string | Date, timeZone: string): Date {
	if (value instanceof Date) {
		return value;
	}
	const text = value.trim();
	if (/(z|[+-]\d{2}:?\d{2})$/i.test(text)) {
		return new Date(text);
	}
	const asUtc = new Date(`${text.replace(" ", "T")}Z`);
	if (Number.isNaN(asUtc.getTime())) {
		return new Date(text);
	}
	let result = new Date(asUtc.getTime() - zoneOffsetMs(asUtc, timeZone));
	// Second pass settles instants next to a DST change.
	const corrected = zoneOffsetMs(result, timeZone);
	if (asUtc.getTime() - corrected !== result.getTime()) {
		result = new Date(asUtc.getTime() - corrected);
	}
	return result;
}

function assertTimeZone(timeZone: string) {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone });
	} catch {
		throw new Error(`Unknown time zone "${timeZone}"`);
	}
}

type ReplyContent = Pick<
	AutomaticReplyEntity,
	"account_email" | "message_text" | "message_html"
>;

interface ReplyTarget {
	userRecord: NonNullable<
		Awaited<ReturnType<typeof imapBaseService.getUserEmail>>
	>;
	replyTo: string;
}

export interface AutoReplySettingsDto {
	isEnabled: boolean;
	onlyDuringPeriod: boolean;
	startTime?: string | Date | null;
	endTime?: string | Date | null;
	timeZone?: string;
	onlyContacts?: boolean;
	replyOutsideOrg?: boolean;
	messageText: string;
	messageHtml?: string | null;
	rateLimitDays?: number;
	blockCalendar?: boolean;
	declineNewInvitations?: boolean;
}

/**
 * Service for managing Vacation / Out of Office Automatic Replies.
 * Implements strict RFC 3834 & RFC 5230 anti-loop safeguards, time window
 * evaluation, and recipient deduplication across our multi-engine cache.
 */
export class VacationSenderService {
	private timer: NodeJS.Timeout | null = null;
	private watching = false;
	/** Senders being replied to right now in this process (`account|sender`). */
	private readonly sending = new Set<string>();
	private rulesSettled: (connectionId: number) => Promise<void> = () =>
		Promise.resolve();

	afterRules(wait: (connectionId: number) => Promise<void>): void {
		this.rulesSettled = wait;
	}

	private get repo() {
		return InjectRepository(AutomaticReplyEntity);
	}

	private inWindow(settings: AutomaticReplyEntity, now = Date.now()): boolean {
		if (!settings.only_during_period) {
			return true;
		}
		if (settings.start_time && now < new Date(settings.start_time).getTime()) {
			return false;
		}
		if (settings.end_time && now > new Date(settings.end_time).getTime()) {
			return false;
		}
		return true;
	}

	async isActive(accountEmail: string): Promise<boolean> {
		const settings = await this.getSettings(accountEmail);
		return Boolean(settings?.is_enabled && this.inWindow(settings));
	}

	/**
	 * Legacy entry point from the SSE `exists` event. New mail is normally
	 * handled through the MessageSyncService arrival hook; this re-checks the
	 * newest few INBOX messages, and per-message claims stop double replies.
	 */
	async handleArrival(
		imap: ImapService,
		accountEmail: string,
		path: string,
		_count: number,
	): Promise<void> {
		if (path.toUpperCase() !== INBOX) {
			return;
		}
		try {
			if (!(await this.isActive(accountEmail))) {
				return;
			}
			const uids = await imap.withMailbox(path, async (box) => {
				const { exists } = box.info;
				if (exists === 0) {
					return [];
				}
				const start = Math.max(1, exists - RECENT_SCAN + 1);
				const recent = await box.fetch(`${start}:${exists}`, false);
				return recent.map((message) => message.uid);
			});
			await this.handleNewMessages(imap, accountEmail, path, uids);
		} catch (error) {
			Logging.dev(
				`[VacationSenderService] arrival check: ${formatImapError(error)}`,
			);
		}
	}

	/**
	 * Evaluate each newly arrived INBOX message (by UID) and send at most one
	 * automatic reply per sender per rate-limit window.
	 */
	async handleNewMessages(
		imap: ImapService,
		accountEmail: string,
		path: string,
		uids: number[],
		connectionId?: number,
	): Promise<number> {
		if (path.toUpperCase() !== INBOX || uids.length === 0) {
			return 0;
		}
		const email = accountEmail.toLowerCase();
		if (!(await this.isActive(email))) {
			return 0;
		}

		const messages = await imap.withMailbox(path, async () => {
			const found: FetchMessageObject[] = [];
			for await (const message of imap
				.getConnection()
				.fetch(
					uids.join(","),
					{ uid: true, envelope: true, headers: true, internalDate: true },
					{ uid: true },
				)) {
				found.push(message);
			}
			return found;
		});

		if (connectionId) await this.rulesSettled(connectionId);

		const engine = imapCache.getEngine();
		let sent = 0;
		for (const message of messages) {
			const received = message.internalDate
				? new Date(message.internalDate).getTime()
				: Date.now();
			if (Date.now() - received > MAX_MESSAGE_AGE_MS) {
				continue;
			}
			const id =
				message.envelope?.messageId || `uid:${message.uid}:${received}`;
			// Claim the message once; every sync path may report it.
			const claimed = await engine.setIfAbsent(
				`vacation_msg:${email}:${id}`,
				{ at: Date.now() },
				HANDLED_TTL_SECONDS,
			);
			if (!claimed) {
				continue;
			}
			const inbound = this.inboundFrom(message);
			try {
				if (await this.evaluateAndSendVacationReply(email, inbound)) {
					sent++;
				}
			} catch (error) {
				Logging.dev(
					`[VacationSenderService] reply failed: ${formatImapError(error)}`,
				);
			}
		}
		return sent;
	}

	inboundFrom(message: FetchMessageObject): InboundEmailContext {
		const headers = parseHeaderBlock(message.headers);
		const returnPath = this.getHeader(headers, "return-path");
		const addresses = (list: { address?: string }[] | undefined) =>
			(list ?? [])
				.map((entry) => entry.address?.toLowerCase())
				.filter((entry): entry is string => Boolean(entry));
		return {
			fromAddress: message.envelope?.from?.[0]?.address || "",
			toAddresses: addresses(message.envelope?.to),
			ccAddresses: addresses(message.envelope?.cc),
			returnPath: returnPath === "<>" ? "" : (emailsIn(returnPath)[0] ?? null),
			subject: message.envelope?.subject || "",
			messageId: message.envelope?.messageId || undefined,
			headers,
		};
	}

	/** Called for every sync that found new mail, from any caller. */
	async onArrivalsHook(event: ArrivalEvent): Promise<void> {
		if (event.path.toUpperCase() !== INBOX) {
			return;
		}
		const user = await imapBaseService.getUserById(event.connectionId);
		if (!user || !(await this.isActive(user.imap_username))) {
			return;
		}
		const imap = await getAuthenticatedImapService(
			user.imap_username,
			event.connectionId,
		);
		await this.handleNewMessages(
			imap,
			user.imap_username,
			event.path,
			event.uids,
			event.connectionId,
		);
	}

	/**
	 * Server-side check for accounts with the responder on and no open tab:
	 * without it, replies would only go out while the web app is open. The
	 * sync it runs reports arrivals through the hook above.
	 */
	start(): boolean {
		if (this.timer || watchInterval() === 0) {
			return Boolean(this.timer);
		}
		const tick = () => {
			this.timer = setTimeout(() => {
				void this.watchOnce().finally(() => {
					if (this.timer) tick();
				});
			}, watchInterval());
			this.timer.unref?.();
		};
		tick();
		return true;
	}

	stop(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	async watchOnce(): Promise<number> {
		if (this.watching) {
			return 0;
		}
		this.watching = true;
		let checked = 0;
		try {
			const enabled = await this.repo.find({ where: { is_enabled: true } });
			for (const settings of enabled) {
				if (!this.inWindow(settings)) {
					continue;
				}
				try {
					if (await this.checkInbox(settings.account_email)) {
						checked++;
					}
				} catch (error) {
					Logging.dev(
						`[VacationSenderService] watch ${settings.account_email}: ${formatImapError(error)}`,
					);
				}
			}
		} catch (error) {
			Logging.dev(`[VacationSenderService] watch: ${formatImapError(error)}`);
		} finally {
			this.watching = false;
		}
		return checked;
	}

	private async checkInbox(accountEmail: string): Promise<boolean> {
		const user = await imapBaseService.getUserEmail(accountEmail);
		if (!user) {
			return false;
		}
		// An open stream already syncs INBOX through IDLE and the folder watcher.
		if (streamPresence.snapshot(user.id).level !== "gone") {
			return false;
		}
		const imap = await getAuthenticatedImapService(user.imap_username, user.id);
		const [current] = await imap.pathStatuses([INBOX]);
		if (!current?.status) {
			return false;
		}
		const row = await mailboxStorageService.getMailboxByPath(user.id, INBOX);
		if (row && !folderDiffers(row, current.status)) {
			return false;
		}
		const delta = await messageSyncService.syncMailbox(imap, user.id, INBOX);
		await announceSync(
			{
				imap,
				email: user.imap_username,
				connectionId: user.id,
				publish: () => undefined,
				isClosed: () => false,
			},
			delta,
		);
		return true;
	}

	/**
	 * Retrieves current automatic reply configuration for an account.
	 */
	async getSettings(
		accountEmail: string,
	): Promise<AutomaticReplyEntity | null> {
		try {
			return await this.repo.findOne({
				where: { account_email: accountEmail.toLowerCase() },
			});
		} catch (error) {
			Logging.dev(
				`[VacationSenderService] getSettings error: ${error instanceof Error ? error.message : undefined}`,
			);
			return null;
		}
	}

	/**
	 * Updates or inserts automatic reply settings for an account.
	 */
	async updateSettings(
		accountEmail: string,
		dto: Partial<AutoReplySettingsDto>,
	): Promise<AutomaticReplyEntity> {
		const email = accountEmail.toLowerCase();
		let entity = await this.repo.findOne({ where: { account_email: email } });
		const timeZone = dto.timeZone || entity?.time_zone || "UTC";
		assertTimeZone(timeZone);

		if (!entity) {
			entity = this.repo.create({
				account_email: email,
				is_enabled: false,
				only_during_period: false,
				time_zone: dto.timeZone || "UTC",
				only_contacts: false,
				reply_outside_org: true,
				message_text: "",
				rate_limit_days: 1,
			});
		}

		if (dto.isEnabled !== undefined) entity.is_enabled = Boolean(dto.isEnabled);
		if (dto.onlyDuringPeriod !== undefined)
			entity.only_during_period = Boolean(dto.onlyDuringPeriod);
		if (dto.startTime !== undefined)
			entity.start_time = dto.startTime
				? scheduleInstant(dto.startTime, timeZone)
				: null;
		if (dto.endTime !== undefined)
			entity.end_time = dto.endTime
				? scheduleInstant(dto.endTime, timeZone)
				: null;
		for (const instant of [entity.start_time, entity.end_time]) {
			if (instant && Number.isNaN(new Date(instant).getTime())) {
				throw new Error("startTime and endTime must be valid dates");
			}
		}
		if (dto.timeZone !== undefined) entity.time_zone = dto.timeZone;
		if (dto.onlyContacts !== undefined)
			entity.only_contacts = Boolean(dto.onlyContacts);
		if (dto.replyOutsideOrg !== undefined)
			entity.reply_outside_org = Boolean(dto.replyOutsideOrg);
		if (dto.messageText !== undefined) entity.message_text = dto.messageText;
		if (dto.messageHtml !== undefined)
			entity.message_html = dto.messageHtml || null;
		if (dto.rateLimitDays !== undefined)
			entity.rate_limit_days = Number(dto.rateLimitDays) || 1;
		if (dto.blockCalendar !== undefined)
			entity.block_calendar = Boolean(dto.blockCalendar);
		if (dto.declineNewInvitations !== undefined)
			entity.decline_new_invitations = Boolean(dto.declineNewInvitations);

		return await this.repo.save(entity);
	}

	/**
	 * Evaluates whether an inbound message qualifies for an automatic vacation response,
	 * verifies anti-loop constraints (RFC 3834), checks deduplication rate limits,
	 * and dispatches the response via outbound SMTP.
	 */
	async evaluateAndSendVacationReply(
		accountEmail: string,
		inbound: InboundEmailContext,
	): Promise<boolean> {
		const email = accountEmail.toLowerCase();
		const settings = await this.getSettings(email);

		if (!settings || !settings.is_enabled) {
			return false;
		}

		// 1. Time Window Evaluation
		if (!this.inWindow(settings)) {
			return false;
		}

		const target = await this.replyTarget(email, inbound);
		if (!target) {
			return false;
		}
		const { userRecord, replyTo } = target;

		// 5. Audience filters
		if (
			settings.reply_outside_org === false &&
			domainOf(replyTo) !== domainOf(email)
		) {
			return false;
		}
		if (
			settings.only_contacts &&
			!(await this.isCorrespondent(userRecord.id, replyTo))
		) {
			return false;
		}

		return this.claimAndSend(
			email,
			settings,
			inbound,
			target,
			settings.rate_limit_days || 1,
		);
	}

	async sendRuleReply(
		accountEmail: string,
		inbound: InboundEmailContext,
		replyText: string,
	): Promise<boolean> {
		const email = accountEmail.toLowerCase();
		const target = await this.replyTarget(email, inbound);
		if (!target) return false;
		return this.claimAndSend(
			email,
			{ account_email: email, message_text: replyText, message_html: null },
			inbound,
			target,
			1,
		);
	}

	private async replyTarget(
		email: string,
		inbound: InboundEmailContext,
	): Promise<ReplyTarget | null> {
		// 2. Strict RFC 3834 Anti-Loop Safety Checks
		if (this.shouldSuppressVacationReply(inbound, email)) {
			return null;
		}

		// 3. RFC 5230 4.5: only answer mail addressed to the account itself
		//    (not Bcc copies, list traffic or spam sent to other addresses).
		const userRecord = await imapBaseService.getUserEmail(email);
		if (!userRecord) {
			Logging.dev(
				`[VacationSenderService] Cannot send vacation reply: Account ${email} not found`,
			);
			return null;
		}
		const own = new Set(
			[email, userRecord.imap_username, userRecord.smtp_username]
				.filter((value): value is string => Boolean(value?.includes("@")))
				.map((value) => value.toLowerCase()),
		);
		const recipients =
			inbound.toAddresses || inbound.ccAddresses
				? [...(inbound.toAddresses ?? []), ...(inbound.ccAddresses ?? [])]
				: [
						...emailsIn(inbound.toAddress),
						...emailsIn(this.getHeader(inbound.headers ?? {}, "to")),
						...emailsIn(this.getHeader(inbound.headers ?? {}, "cc")),
					];
		if (!recipients.some((address) => own.has(address.toLowerCase()))) {
			return null;
		}

		// 4. RFC 3834 4: personal responses go to the Return-Path when known.
		const replyTo = (inbound.returnPath || inbound.fromAddress)
			.trim()
			.toLowerCase();
		if (!replyTo || own.has(replyTo)) {
			return null;
		}
		return { userRecord, replyTo };
	}

	private async claimAndSend(
		email: string,
		content: ReplyContent,
		inbound: InboundEmailContext,
		{ userRecord, replyTo }: ReplyTarget,
		rateLimitDays: number,
	): Promise<boolean> {
		// 6. One reply per sender per window: claim it atomically so the SSE
		//    stream and the background watchers cannot both send.
		const lockKey = `${email}|${replyTo}`;
		if (this.sending.has(lockKey)) {
			return false;
		}
		this.sending.add(lockKey);
		const cacheEngine = imapCache.getEngine();
		const dedupeKey = `vacation_reply:${email}:${replyTo}`;
		const ttlSeconds = rateLimitDays * 86400;
		try {
			const claimed = await cacheEngine.setIfAbsent(
				dedupeKey,
				{ sentAt: Date.now() },
				ttlSeconds,
			);
			if (!claimed) {
				Logging.dev(
					`[VacationSenderService] Suppressed: Already replied to ${replyTo} within rate limit window`,
				);
				return false;
			}

			const userConfig = imapBaseService.configDTO(userRecord);
			try {
				await this.dispatchVacationEmail(
					content,
					{ ...inbound, fromAddress: replyTo },
					userConfig,
				);
			} catch (error) {
				// Release the claim so a later message can retry.
				await cacheEngine.delete(dedupeKey);
				throw error;
			}
		} finally {
			this.sending.delete(lockKey);
		}
		const sender = replyTo;

		Logging.dev(
			`[VacationSenderService] Dispatched automatic reply to ${sender} for "${inbound.subject}" (TTL: ${ttlSeconds}s)`,
		);
		return true;
	}

	/**
	 * Strict RFC 3834 & RFC 5230 Anti-Loop and Suppression Rules.
	 */
	shouldSuppressVacationReply(
		inbound: InboundEmailContext,
		accountEmail: string,
	): boolean {
		const from = (inbound.fromAddress || "").trim().toLowerCase();
		const headers = inbound.headers || {};

		// 1. Self-Sent Check: Don't reply to self or internal test syncs
		if (from === accountEmail.toLowerCase()) {
			return true;
		}

		// 2. Bounce / DSN / Postmaster Checks
		const returnPath = this.getHeader(headers, "return-path");
		if (
			returnPath === "<>" ||
			returnPath === "" ||
			from.includes("mailer-daemon") ||
			from.includes("postmaster")
		) {
			return true;
		}

		// 3. RFC 3834 Auto-Submitted Header: Stop bot-to-bot reply loops
		const autoSubmitted = this.getHeader(headers, "auto-submitted");
		if (autoSubmitted && autoSubmitted.toLowerCase() !== "no") {
			return true;
		}

		// 4. Mailing List Headers: Never broadcast vacation notices to lists
		if (
			this.getHeader(headers, "list-id") ||
			this.getHeader(headers, "list-unsubscribe") ||
			this.getHeader(headers, "x-mailing-list") ||
			this.getHeader(headers, "mailing-list")
		) {
			return true;
		}

		// 5. Precedence Checks: bulk, list, junk
		const precedence = this.getHeader(headers, "precedence");
		if (
			precedence &&
			["bulk", "list", "junk"].includes(precedence.toLowerCase())
		) {
			return true;
		}

		// 6. Microsoft Exchange Auto-Response Suppression
		const xAutoSuppress = this.getHeader(headers, "x-auto-response-suppress");
		if (
			xAutoSuppress &&
			(xAutoSuppress.includes("All") ||
				xAutoSuppress.includes("OOF") ||
				xAutoSuppress.includes("AutoReply"))
		) {
			return true;
		}

		// 7. Generic No-Reply Senders
		if (/^(no-?reply|donotreply|notifications?|support-alerts)@/i.test(from)) {
			return true;
		}

		// 8. Spam Flag
		const spamFlag = this.getHeader(headers, "x-spam-flag");
		if (spamFlag && spamFlag.toUpperCase() === "YES") {
			return true;
		}

		return false;
	}

	/**
	 * Dispatches RFC 3834 compliant automated message via SMTP.
	 */
	private async dispatchVacationEmail(
		settings: ReplyContent,
		inbound: InboundEmailContext,
		userConfig: Parameters<typeof createSmtpTransport>[0],
	): Promise<void> {
		const transport = await createSmtpTransport(userConfig);

		const cleanSubject = inbound.subject.startsWith("Automatic reply:")
			? inbound.subject
			: `Automatic reply: ${inbound.subject}`;

		await transport.sendMail({
			from: `"${settings.account_email.split("@")[0]}" <${settings.account_email}>`,
			to: inbound.fromAddress,
			subject: cleanSubject,
			text: settings.message_text,
			html: settings.message_html || undefined,
			headers: {
				"Auto-Submitted": "auto-replied",
				Precedence: "bulk",
				"X-Auto-Response-Suppress": "All",
				...(inbound.messageId
					? {
							"In-Reply-To": inbound.messageId,
							References: inbound.messageId,
						}
					: {}),
			},
		});
	}

	/**
	 * Approximates "contacts": there is no address book in this service, so a
	 * contact is anyone the account has sent mail to (stored Sent messages).
	 */
	private async isCorrespondent(
		connectionId: number,
		address: string,
	): Promise<boolean> {
		try {
			const found = await InjectRepository(MessageEntity)
				.createQueryBuilder("message")
				.innerJoin(MailboxEntity, "mailbox", "mailbox.id = message.mailbox_id")
				.where("mailbox.connection_id = :connectionId", { connectionId })
				.andWhere(
					"(mailbox.special_use = :sent OR LOWER(mailbox.name) IN (:...names))",
					{ sent: "\\Sent", names: ["sent", "sent items", "sent mail"] },
				)
				.andWhere("LOWER(message.to_address) LIKE :address", {
					address: `%${address.toLowerCase().replace(/[%_\\]/g, "\\$&")}%`,
				})
				.getCount();
			return found > 0;
		} catch (error) {
			Logging.dev(
				`[VacationSenderService] contact lookup failed: ${error instanceof Error ? error.message : undefined}`,
			);
			return false;
		}
	}

	private getHeader(
		headers: Record<string, string | string[] | undefined>,
		key: string,
	): string | null {
		const targetKey = key.toLowerCase();
		for (const [k, v] of Object.entries(headers)) {
			if (k.toLowerCase() === targetKey) {
				if (!v) return null;
				return Array.isArray(v) ? v[0] : String(v);
			}
		}
		return null;
	}
}

export const vacationSenderService = new VacationSenderService();

messageSyncService.onArrivals((event) =>
	vacationSenderService.onArrivalsHook(event),
);
AppEvents.on("start", () => {
	vacationSenderService.start();
});
AppEvents.on("shutdown", () => {
	vacationSenderService.stop();
});
