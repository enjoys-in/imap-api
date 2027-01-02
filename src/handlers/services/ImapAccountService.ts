import {
	AutomaticReplyEntity,
	ImapUsersEmailConnectionEntity,
} from "@/factory/entities";
import { InjectRepository } from "@/factory/typeorm";
import type { Request, Response } from "express";
import { ImapFlow } from "imapflow";
import { createTransport } from "nodemailer";
import { RateLimiterMemory } from "rate-limiter-flexible";
import { imapCache } from "../cache/ImapCacheService";
import { ImapFactory } from "../factory/ImapFactory";
import { formatImapError } from "../helpers/error.helper";
import { requireIdentity } from "../helpers/mailbox.helper";
import { assertMailServerAllowed } from "../helpers/mailhost.helper";
import { sendError, sendSuccess } from "../helpers/response.helper";

/** Connection tests reach out to other servers: a few per minute per user. */
const testLimiter = new RateLimiterMemory({
	keyPrefix: "account-test",
	points: 10,
	duration: 60,
});

interface TestResult {
	ok: boolean;
	error: string | null;
	unreachable?: boolean;
}

const UNREACHABLE = /ETIMEDOUT|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH/;

const text = (value: unknown) =>
	typeof value === "string" ? value.trim() : "";
const bool = (value: unknown) =>
	value === true || value === "true" || value === 1;
const errorMessage = (error: unknown) =>
	error instanceof Error ? error.message : String(error);
const errorStatus = (error: unknown) =>
	(error as { status?: number } | null)?.status;

async function testImap(body: Record<string, unknown>): Promise<TestResult> {
	const host = text(body.imap_host);
	const port = Number(body.imap_port);
	try {
		await assertMailServerAllowed("IMAP", host, port);
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
	const probe = new ImapFlow({
		host,
		port,
		secure: bool(body.imap_secure),
		auth: {
			user: text(body.imap_username),
			pass: String(body.imap_password ?? ""),
		},
		logger: false,
		tls: { servername: host },
		connectionTimeout: 15_000,
		greetingTimeout: 10_000,
	});
	probe.on("error", () => {});
	try {
		await probe.connect();
		return { ok: true, error: null };
	} catch (error) {
		return { ok: false, error: formatImapError(error) };
	} finally {
		await probe.logout().catch(() => probe.close());
	}
}

async function testSmtp(body: Record<string, unknown>): Promise<TestResult> {
	const host = text(body.smtp_host) || text(body.imap_host);
	const secure = bool(body.smtp_secure);
	const port = Number(body.smtp_port) || (secure ? 465 : 587);
	try {
		await assertMailServerAllowed("SMTP", host, port);
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
	const transport = createTransport({
		host,
		port,
		secure,
		auth: {
			user: text(body.smtp_username) || text(body.imap_username),
			pass: String(body.smtp_password ?? body.imap_password ?? ""),
		},
		connectionTimeout: 15_000,
		greetingTimeout: 10_000,
	});
	try {
		await transport.verify();
		return { ok: true, error: null };
	} catch (error) {
		const reason =
			(error as { message?: string } | null)?.message ?? String(error);
		const code = (error as { code?: unknown } | null)?.code;
		if (UNREACHABLE.test(`${code} ${reason}`)) {
			return {
				ok: false,
				unreachable: true,
				error: `AirSend's server could not reach ${host}:${port} (${reason}). Its hosting network may block this port.`,
			};
		}
		return { ok: false, error: reason };
	} finally {
		transport.close();
	}
}

/** SMTP settings from `body`, with anything left out taken from the stored account. */
function smtpWithStored(
	account: ImapUsersEmailConnectionEntity,
	body: Record<string, unknown>,
) {
	const shared = bool(body.smtp_shares_login) && account.auth_type !== "oauth2";
	return {
		imap_host: account.imap_host,
		imap_username: account.imap_username,
		smtp_host: text(body.smtp_host) || account.smtp_host,
		smtp_port:
			body.smtp_port !== undefined ? Number(body.smtp_port) : account.smtp_port,
		smtp_secure:
			body.smtp_secure !== undefined
				? bool(body.smtp_secure)
				: account.smtp_secure,
		smtp_username: shared
			? account.imap_username
			: text(body.smtp_username) || account.smtp_username,
		smtp_password:
			typeof body.smtp_password === "string" && body.smtp_password
				? body.smtp_password
				: shared
					? account.imap_password
					: account.smtp_password,
	};
}

/** `acc-12` or `12`; only the signed-in account may be changed. */
function ownAccountId(req: Request): number {
	const { connectionId } = requireIdentity(req);
	const requested = Number(String(req.params?.id ?? "").replace(/^acc-/, ""));
	if (requested !== connectionId) {
		throw Object.assign(new Error("You can only change your own account"), {
			status: 403,
		});
	}
	return connectionId;
}

export class ImapAccountService {
	private get accounts() {
		return InjectRepository(ImapUsersEmailConnectionEntity);
	}

	/**
	 * POST /accounts/test: check IMAP and SMTP settings without saving them.
	 * Body: the same fields as /validate. `skipSmtp: true` tests IMAP only;
	 * `smtpOnly: true` tests SMTP only, filling missing SMTP fields (such as
	 * the password) from the signed-in account.
	 */
	async test(req: Request, res: Response) {
		try {
			const { connectionId } = requireIdentity(req);
			try {
				await testLimiter.consume(String(connectionId));
			} catch {
				return sendError(
					res,
					"Too many connection tests. Wait a minute.",
					undefined,
					429,
				);
			}
			const body = (req.body ?? {}) as Record<string, unknown>;
			const smtpOnly = bool(body.smtpOnly);
			let smtpBody = body;
			if (smtpOnly) {
				const account = await this.accounts.findOne({
					where: { id: connectionId },
				});
				if (!account)
					return sendError(res, "Account not found", undefined, 404);
				smtpBody = smtpWithStored(account, body);
			}
			const [imap, smtp] = await Promise.all([
				smtpOnly ? Promise.resolve(null) : testImap(body),
				bool(body.skipSmtp) ? Promise.resolve(null) : testSmtp(smtpBody),
			]);
			const ok = (imap?.ok ?? true) && (smtp?.ok ?? true);
			return sendSuccess(
				res,
				{ ok, imap, smtp },
				ok ? "Connection works" : "Connection failed",
			);
		} catch (error) {
			return sendError(res, error);
		}
	}

	/**
	 * PATCH /accounts/:id: change the display name, the IMAP or SMTP server, or
	 * the password of the signed-in account. New settings are
	 * checked against the servers before they are saved.
	 */
	async update(req: Request, res: Response) {
		try {
			const id = ownAccountId(req);
			const account = await this.accounts.findOne({ where: { id } });
			if (!account) {
				return sendError(res, "Account not found", undefined, 404);
			}
			const body = (req.body ?? {}) as Record<string, unknown>;

			if (body.display_name !== undefined || body.displayName !== undefined) {
				const name = text(body.display_name ?? body.displayName);
				if (name.length > 200) throw new Error("Display name is too long");
				account.display_name = name;
			}

			const newPassword =
				typeof body.imap_password === "string" ? body.imap_password : "";
			const imapKeys = ["imap_host", "imap_port", "imap_secure"];
			if (newPassword || imapKeys.some((key) => body[key] !== undefined)) {
				if (account.auth_type === "oauth2") {
					throw new Error(
						"This account signs in with Google or Microsoft, so its server and password cannot be changed here",
					);
				}
				const next = {
					imap_host: text(body.imap_host) || account.imap_host,
					imap_port:
						body.imap_port !== undefined
							? Number(body.imap_port)
							: account.imap_port,
					imap_secure:
						body.imap_secure !== undefined
							? bool(body.imap_secure)
							: account.imap_secure,
					imap_password: newPassword || account.imap_password,
				};
				const result = await testImap({
					...next,
					imap_username: account.imap_username,
				});
				if (!result.ok) {
					return sendError(
						res,
						`IMAP check failed: ${result.error}`,
						undefined,
						400,
					);
				}
				Object.assign(account, next, { imap_configured: true });
			}

			let smtpWarning: string | null = null;
			const smtpKeys = [
				"smtp_host",
				"smtp_port",
				"smtp_secure",
				"smtp_username",
				"smtp_password",
				"smtp_shares_login",
			];
			if (smtpKeys.some((key) => body[key] !== undefined)) {
				const next = smtpWithStored(account, body);
				const result = await testSmtp(next);
				if (!result.ok && !result.unreachable) {
					return sendError(
						res,
						`SMTP check failed: ${result.error}`,
						undefined,
						400,
					);
				}
				smtpWarning = result.error;
				Object.assign(account, {
					smtp_host: next.smtp_host,
					smtp_port: next.smtp_port,
					smtp_secure: next.smtp_secure,
					smtp_username: next.smtp_username,
					smtp_password: next.smtp_password,
					smtp_configured: result.ok,
				});
			}

			const saved = await this.accounts.save(account);
			// Reconnect with the new settings on next use.
			ImapFactory.removeInstance(id);
			await imapCache.invalidateUser(saved.imap_username);
			return sendSuccess(
				res,
				{
					id: `acc-${saved.id}`,
					displayName: saved.display_name || saved.imap_username,
					email: saved.imap_username,
					smtpHost: saved.smtp_host,
					smtpPort: saved.smtp_port,
					smtpSecurity: saved.smtp_secure ? "SslOnConnect" : "StartTls",
					smtpConfigured: Boolean(saved.smtp_configured),
					smtpWarning,
				},
				"Account updated",
			);
		} catch (error) {
			return sendError(res, error, undefined, errorStatus(error));
		}
	}

	/**
	 * DELETE /accounts/:id: remove the signed-in account and everything stored
	 * for it (folders, cached mail, tokens, push subscriptions, settings, auto
	 * replies). The mailbox on the mail server is not touched.
	 */
	async remove(req: Request, res: Response) {
		try {
			const id = ownAccountId(req);
			const account = await this.accounts.findOne({ where: { id } });
			if (!account) {
				return sendError(res, "Account not found", undefined, 404);
			}
			const email = account.imap_username;
			await this.accounts.manager.transaction(async (manager) => {
				await manager
					.getRepository(AutomaticReplyEntity)
					.createQueryBuilder()
					.delete()
					.where("LOWER(account_email) = LOWER(:email)", { email })
					.execute();
				// Folders, messages, quotas, tokens, grants, push subscriptions and
				// settings go with it through ON DELETE CASCADE.
				await manager
					.getRepository(ImapUsersEmailConnectionEntity)
					.delete({ id });
			});
			ImapFactory.removeInstance(id);
			ImapFactory.removeInstance(email);
			await imapCache.invalidateUser(email);
			res.clearCookie("access_token");
			return sendSuccess(
				res,
				{ id: `acc-${id}`, deleted: true },
				"Account removed",
			);
		} catch (error) {
			return sendError(res, error, undefined, errorStatus(error));
		}
	}
}

export const imapAccountService = new ImapAccountService();
