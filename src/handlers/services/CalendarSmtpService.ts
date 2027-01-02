import { __CONFIG__ } from "@/app/config";
import type { ImapUsersEmailConnectionEntity } from "@/factory/entities/imap.entity";
import { JwtAuth } from "@/middlewares/auth.Middleware";
import type { Request, Response } from "express";
import { requireIdentity } from "../helpers/mailbox.helper";
import { sendError, sendSuccess } from "../helpers/response.helper";
import imapBaseService from "./imapBaseService";

const CALENDAR_ID = /^[\w-]{1,128}$/;
const REQUEST_TIMEOUT_MS = 30_000;

class CalendarSmtpError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

interface CalendarAnswer {
	success?: boolean;
	message?: string;
	error?: { details?: string };
}

export interface CalendarSmtpSettings {
	host: string;
	port: number;
	username: string;
	password: string;
	from_email: string;
	from_name: string;
	encryption: "ssl" | "starttls";
}

export function calendarSmtpFor(
	account: Pick<
		ImapUsersEmailConnectionEntity,
		| "auth_type"
		| "smtp_configured"
		| "smtp_host"
		| "smtp_port"
		| "smtp_secure"
		| "smtp_username"
		| "smtp_password"
		| "imap_username"
		| "imap_password"
		| "display_name"
	>,
): CalendarSmtpSettings {
	if (account.auth_type === "oauth2") {
		throw new CalendarSmtpError(
			"This account signs in with Google or Microsoft, so its SMTP login cannot be shared with the calendar. Choose another way to send invitations.",
			422,
		);
	}
	if (!account.smtp_host || !account.smtp_configured) {
		throw new CalendarSmtpError(
			"This mail account has no working SMTP server to share. Turn on sending for the account first.",
			422,
		);
	}
	const port = Number(account.smtp_port) || (account.smtp_secure ? 465 : 587);
	return {
		host: account.smtp_host,
		port,
		username: account.smtp_username || account.imap_username,
		password: account.smtp_password || account.imap_password,
		from_email: account.imap_username,
		from_name: account.display_name || "",
		encryption: account.smtp_secure || port === 465 ? "ssl" : "starttls",
	};
}

function calendarApiUrl(): string {
	const url = __CONFIG__.CALENDAR.API_URL;
	if (!url) {
		throw new CalendarSmtpError(
			"The calendar server address is not set on the mail server (CALENDAR_API_URL).",
			503,
		);
	}
	return url;
}

async function callCalendar(
	path: string,
	method: "POST" | "PUT",
	token: string,
	body: CalendarSmtpSettings,
): Promise<void> {
	const url = `${calendarApiUrl()}${path}`;
	let response: globalThis.Response;
	try {
		response = await fetch(url, {
			method,
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch {
		throw new CalendarSmtpError(
			"The calendar server could not be reached.",
			502,
		);
	}
	const answer = (await response.json().catch(() => ({}))) as CalendarAnswer;
	if (!response.ok || answer.success !== true) {
		const message =
			answer.message || `The calendar server answered ${response.status}.`;
		throw new CalendarSmtpError(message, response.status >= 500 ? 502 : 422);
	}
}

export class CalendarSmtpService {
	async useAccountSmtp(req: Request, res: Response) {
		try {
			const { email } = requireIdentity(req);
			const calendarId = String(req.body?.calendarId ?? "");
			if (!CALENDAR_ID.test(calendarId)) {
				throw new CalendarSmtpError("A calendar id is required.", 400);
			}
			const token = JwtAuth.bearerToken(req);
			if (!token) throw new CalendarSmtpError("Sign in again.", 401);
			const account = await imapBaseService.getUserEmail(email);
			if (!account) throw new CalendarSmtpError("Mail account not found.", 404);

			const settings = calendarSmtpFor(account);
			const path = `/api/calendars/${encodeURIComponent(calendarId)}/smtp`;
			await callCalendar(`${path}/test`, "POST", token, settings);
			await callCalendar(path, "PUT", token, settings);
			return sendSuccess(
				res,
				{
					host: settings.host,
					port: settings.port,
					fromEmail: settings.from_email,
				},
				"The calendar now sends invitations with this account's SMTP server",
			);
		} catch (error) {
			const status = error instanceof CalendarSmtpError ? error.status : 500;
			return sendError(
				res,
				error,
				"The SMTP server could not be shared with the calendar",
				status,
			);
		}
	}
}

export const calendarSmtpService = new CalendarSmtpService();
