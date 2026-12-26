import { Logging } from "@/logs";
import type { FetchMessageObject } from "imapflow";
import { type ParsedMail, simpleParser } from "mailparser";
import type Mail from "nodemailer/lib/mailer";
import { imapCache } from "../../cache/ImapCacheService";
import { formatImapError } from "../../helpers/error.helper";
import { createSmtpTransport } from "../../helpers/smtp.helper";
import { imapEventHub } from "../ImapEventHub";
import type { ImapService } from "../ImapService";
import { ImapStreamEvent } from "../ImapStreamEvent";
import {
	type HeaderMap,
	parseHeaderBlock,
	vacationSenderService,
} from "../VacationSenderService";
import imapBaseService from "../imapBaseService";
import type { FilterPlan, OutboundStep } from "./filterPlan";

export const FORWARD_CHAIN_HEADER = "x-airsend-forwarded";

const MAX_FORWARD_HOPS = 5;
const MAX_FORWARD_BYTES = 25 * 1024 * 1024;
const MAX_FORWARDS_PER_HOUR = 200;
const CLAIM_SECONDS = 7 * 86400;
const HOUR_MS = 60 * 60 * 1000;
const RETRY_DELAY_MS = 3000;

export interface OutboundContext {
	imap: ImapService;
	email: string;
	connectionId: number;
	path: string;
}

export interface OutboundOutcome {
	sent: number;
	failed: number;
}

type StepResult = "sent" | "skipped";

const recentForwards = new Map<number, number[]>();

function reserveForward(connectionId: number, now = Date.now()): boolean {
	const recent = (recentForwards.get(connectionId) ?? []).filter(
		(at) => now - at < HOUR_MS,
	);
	const allowed = recent.length < MAX_FORWARDS_PER_HOUR;
	if (allowed) recent.push(now);
	recentForwards.set(connectionId, recent);
	return allowed;
}

const headerValues = (headers: HeaderMap, name: string): string[] => {
	const value = headers[name];
	if (value === undefined) return [];
	return Array.isArray(value) ? value : [value];
};

export function forwardChain(headers: HeaderMap): string[] {
	return headerValues(headers, FORWARD_CHAIN_HEADER)
		.flatMap((value) => value.split(","))
		.map((value) => value.trim().toLowerCase())
		.filter(Boolean);
}

export function forwardTargets(
	account: string,
	sender: string,
	headers: HeaderMap,
	requested: readonly string[],
): string[] {
	const chain = forwardChain(headers);
	const own = account.toLowerCase();
	const from = sender.trim().toLowerCase();
	const bounce =
		headerValues(headers, "return-path").some(
			(value) => value.trim() === "<>",
		) || /^(mailer-daemon|postmaster)@/.test(from);
	if (bounce || chain.includes(own) || chain.length >= MAX_FORWARD_HOPS) {
		return [];
	}
	return requested.filter(
		(address) =>
			address !== own && address !== from && !chain.includes(address),
	);
}

const escapeHtml = (value: string): string =>
	value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

const addressText = (value: ParsedMail["to"]): string =>
	(Array.isArray(value) ? value : value ? [value] : [])
		.map((entry) => entry.text)
		.join(", ");

export function buildForward(
	account: { address: string; name?: string | null },
	parsed: ParsedMail,
	headers: HeaderMap,
	targets: string[],
): Mail.Options {
	const subject = parsed.subject || "(No Subject)";
	const lines: [string, string][] = [
		["From", parsed.from?.text ?? ""],
		["Date", parsed.date?.toUTCString() ?? ""],
		["Subject", subject],
		["To", addressText(parsed.to)],
		["Cc", addressText(parsed.cc)],
	];
	const shown = lines.filter(([, value]) => value);
	const title = "---------- Forwarded message ----------";
	const html = parsed.html || undefined;
	return {
		from: { name: account.name || "", address: account.address },
		to: targets,
		replyTo: addressText(parsed.replyTo) || parsed.from?.text || undefined,
		subject: /^fwd?:/i.test(subject) ? subject : `Fwd: ${subject}`,
		text: `${title}\n${shown.map(([name, value]) => `${name}: ${value}`).join("\n")}\n\n${parsed.text ?? ""}`,
		html: html
			? `<div>${title}<br>${shown
					.map(([name, value]) => `<b>${name}:</b> ${escapeHtml(value)}`)
					.join("<br>")}</div><br>${html}`
			: undefined,
		attachments: parsed.attachments.map((attachment) => ({
			filename: attachment.filename,
			content: attachment.content,
			contentType: attachment.contentType,
			cid: attachment.cid,
			contentDisposition: attachment.related ? "inline" : "attachment",
		})),
		headers: {
			"X-AirSend-Forwarded": [
				...forwardChain(headers),
				account.address.toLowerCase(),
			].join(", "),
			"Auto-Submitted": "auto-generated",
			"X-Auto-Response-Suppress": "All",
		},
		disableFileAccess: true,
		disableUrlAccess: true,
	};
}

async function sendWithRetry(run: () => Promise<unknown>): Promise<void> {
	try {
		await run();
	} catch {
		await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
		await run();
	}
}

async function forward(
	ctx: OutboundContext,
	message: FetchMessageObject,
	requested: readonly string[],
): Promise<StepResult> {
	const headers = parseHeaderBlock(message.headers);
	const sender = message.envelope?.from?.[0]?.address ?? "";
	const targets = forwardTargets(ctx.email, sender, headers, requested);
	if (targets.length === 0) return "skipped";
	if (!message.size || message.size > MAX_FORWARD_BYTES) {
		throw new Error("the message is too large to forward (25 MB limit)");
	}

	const engine = imapCache.getEngine();
	const identity = message.envelope?.messageId || `${ctx.path}:${message.uid}`;
	const claimed: { address: string; key: string }[] = [];
	for (const address of targets) {
		const key = `rule_forward:${ctx.connectionId}:${identity}:${address}`;
		if (await engine.setIfAbsent(key, { at: Date.now() }, CLAIM_SECONDS)) {
			claimed.push({ address, key });
		}
	}
	if (claimed.length === 0) return "skipped";

	try {
		if (!reserveForward(ctx.connectionId)) {
			throw new Error(
				`more than ${MAX_FORWARDS_PER_HOUR} messages were forwarded in the last hour`,
			);
		}
		const [full] = await ctx.imap.fetchMessagesByUids(
			ctx.path,
			[message.uid],
			{ uid: true, source: true },
		);
		if (!full?.source) throw new Error("the message could not be read");
		const user = await imapBaseService.getUserById(ctx.connectionId);
		if (!user) throw new Error("the account was not found");
		const parsed = await simpleParser(full.source, { skipImageLinks: true });
		const transport = await createSmtpTransport(user);
		const mail = buildForward(
			{ address: ctx.email, name: user.display_name },
			parsed,
			headers,
			claimed.map(({ address }) => address),
		);
		await sendWithRetry(() => transport.sendMail(mail));
		return "sent";
	} catch (error) {
		await Promise.all(claimed.map(({ key }) => engine.delete(key)));
		throw error;
	}
}

async function runStep(
	ctx: OutboundContext,
	message: FetchMessageObject,
	{ action }: OutboundStep,
): Promise<StepResult> {
	if (action.type === "forward") {
		return forward(ctx, message, action.forwardTo ?? []);
	}
	const replied = await vacationSenderService.sendRuleReply(
		ctx.email,
		vacationSenderService.inboundFrom(message),
		action.replyText ?? "",
	);
	return replied ? "sent" : "skipped";
}

export async function runOutbound(
	ctx: OutboundContext,
	plan: Pick<FilterPlan, "uid" | "outbound">,
): Promise<OutboundOutcome> {
	const outcome: OutboundOutcome = { sent: 0, failed: 0 };
	let message: FetchMessageObject | undefined;
	for (const step of plan.outbound) {
		try {
			message ??= (
				await ctx.imap.fetchMessagesByUids(ctx.path, [plan.uid], {
					uid: true,
					envelope: true,
					headers: true,
					size: true,
				})
			)[0];
			if (!message) throw new Error("the message is no longer in the folder");
			if ((await runStep(ctx, message, step)) === "sent") outcome.sent++;
		} catch (error) {
			if (step.action.type === "forward") outcome.failed++;
			const reason = formatImapError(error);
			Logging.dev(
				`[MailFilters] ${ctx.connectionId}: rule "${step.ruleName}" could not ${step.action.type} UID ${plan.uid}: ${reason}`,
				"error",
			);
			imapEventHub.publish(ctx.email, ImapStreamEvent.WARNING, {
				rule: step.ruleName,
				message: `Could not ${step.action.type} a message: ${reason}`,
			});
		}
	}
	return outcome;
}
