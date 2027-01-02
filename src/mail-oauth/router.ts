import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { __CONFIG__ } from "@/app/config";
import { activeAccounts } from "@/handlers/services/activeAccounts";
import imapBaseService from "@/handlers/services/imapBaseService";
import { Logging } from "@/logs";
import { publicBaseUrl } from "@/mcp/oauth/config";
import utils from "@/utils";
import { MiscellaneousHelper } from "@/utils/helpers/misc";
import { decryptSecret, encryptSecret } from "@/utils/helpers/security";
import type { ImapRequestBody } from "@/utils/interfaces/imap.interface";
import { AppRoles } from "@/utils/interfaces/user.interface";
import { type Request, type Response, Router } from "express";
import { ImapFlow } from "imapflow";
import {
	type MailOAuthProviderConfig,
	idTokenClaims,
	mailOAuthProvider,
	requestTokens,
} from "./providers";
import { tokenColumns } from "./tokens";

/**
 * Sign-in with Google or Microsoft for mailboxes that refuse passwords.
 *
 *   GET /oauth/mail/:provider/start     -> provider consent screen
 *   GET /oauth/mail/:provider/callback  -> account created/updated, browser sent
 *                                          to the app with #token=... (fragment)
 *
 * The state and PKCE verifier live in an encrypted, httpOnly cookie bound to
 * the browser that started, so this works across processes.
 */

const STATE_COOKIE = "mail_oauth";
const STATE_TTL_MS = 10 * 60_000;
const LOGIN_TTL_MS = 60 * 24 * 60 * 60 * 1000;

interface PendingSignIn {
	state: string;
	verifier: string;
	provider: string;
	redirect: string;
	exp: number;
}

const isProduction = () => __CONFIG__.APP.APP_ENV.toUpperCase() !== "DEV";

function callbackUrl(req: Request, provider: string): string {
	const base = __CONFIG__.MAIL_OAUTH.CALLBACK_BASE || publicBaseUrl(req);
	return `${base}/oauth/mail/${provider}/callback`;
}

/**
 * The redirect a start request may use: its own ?redirect= when its origin is
 * on the allow-list (the default redirect's origin is always allowed), else
 * the configured default. Never an arbitrary URL.
 */
function allowedRedirect(requested: unknown): string | null {
	const fallback = __CONFIG__.MAIL_OAUTH.DEFAULT_REDIRECT;
	if (typeof requested !== "string" || !requested) return fallback || null;
	let target: URL;
	try {
		target = new URL(requested);
	} catch {
		return null;
	}
	if (
		target.protocol !== "https:" &&
		!(
			target.protocol === "http:" &&
			["localhost", "127.0.0.1"].includes(target.hostname)
		)
	) {
		return null;
	}
	const origins = new Set<string>();
	for (const entry of [fallback, ...__CONFIG__.MAIL_OAUTH.ALLOWED_REDIRECTS]) {
		try {
			if (entry) origins.add(new URL(entry).origin);
		} catch {
			// ignore malformed allow-list entries
		}
	}
	return origins.has(target.origin) ? target.toString().split("#")[0] : null;
}

function sameText(a: string, b: string): boolean {
	const hashA = createHash("sha256").update(a).digest();
	const hashB = createHash("sha256").update(b).digest();
	return timingSafeEqual(hashA, hashB);
}

function readPending(req: Request): PendingSignIn | null {
	const raw = req.cookies?.[STATE_COOKIE];
	if (typeof raw !== "string" || !raw) return null;
	try {
		const pending = JSON.parse(decryptSecret(raw, "")) as PendingSignIn;
		return pending.exp > Date.now() ? pending : null;
	} catch {
		return null;
	}
}

function plainError(res: Response, status: number, message: string) {
	res
		.status(status)
		.type("text/plain")
		.set("Cache-Control", "no-store")
		.send(message);
}

/** Back to the app with the outcome in the fragment, which never reaches a server log. */
function finish(
	res: Response,
	redirect: string,
	values: Record<string, string>,
) {
	res.set("Cache-Control", "no-store");
	res.redirect(302, `${redirect}#${new URLSearchParams(values).toString()}`);
}

/** Prove the token opens this mailbox with a real XOAUTH2 IMAP login. */
async function canOpenMailbox(
	provider: MailOAuthProviderConfig,
	email: string,
	accessToken: string,
): Promise<boolean> {
	const probe = new ImapFlow({
		host: provider.imap.host,
		port: provider.imap.port,
		secure: provider.imap.secure,
		auth: { user: email, accessToken },
		logger: false,
		connectionTimeout: 15_000,
		greetingTimeout: 10_000,
	});
	probe.on("error", () => {});
	try {
		await probe.connect();
		return true;
	} catch {
		return false;
	} finally {
		await probe.logout().catch(() => probe.close());
	}
}

const router = Router();

/** Which sign-in buttons a client should offer: providers with credentials set. */
router.get("/oauth/mail/providers", (_req: Request, res: Response) => {
	res.set("Cache-Control", "public, max-age=300");
	res.json({
		success: true,
		message: "OK",
		result: {
			google: mailOAuthProvider("google") !== null,
			microsoft: mailOAuthProvider("microsoft") !== null,
		},
	});
});

router.get("/oauth/mail/:provider/start", (req: Request, res: Response) => {
	const provider = mailOAuthProvider(req.params.provider);
	if (!provider) {
		return plainError(
			res,
			404,
			`Sign-in with "${req.params.provider}" is not available on this server.`,
		);
	}
	const redirect = allowedRedirect(req.query.redirect);
	if (!redirect) {
		return plainError(
			res,
			400,
			"No allowed redirect: set MAIL_OAUTH_DEFAULT_REDIRECT, or pass ?redirect= on an origin listed in MAIL_OAUTH_ALLOWED_REDIRECTS.",
		);
	}

	const state = randomBytes(24).toString("base64url");
	const verifier = randomBytes(48).toString("base64url");
	const pending: PendingSignIn = {
		state,
		verifier,
		provider: provider.id,
		redirect,
		exp: Date.now() + STATE_TTL_MS,
	};
	res.cookie(STATE_COOKIE, encryptSecret(JSON.stringify(pending)), {
		httpOnly: true,
		secure: isProduction(),
		// The callback is a top-level GET from the provider: Lax cookies are sent.
		sameSite: "lax",
		maxAge: STATE_TTL_MS,
		path: "/oauth/mail",
	});

	const url = new URL(provider.authorizeUrl);
	url.search = new URLSearchParams({
		client_id: provider.clientId,
		redirect_uri: callbackUrl(req, provider.id),
		response_type: "code",
		scope: provider.scope,
		state,
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
		...provider.authorizeParams,
		...(typeof req.query.login_hint === "string"
			? { login_hint: req.query.login_hint }
			: {}),
	}).toString();
	res.set("Cache-Control", "no-store");
	return res.redirect(302, url.toString());
});

router.get(
	"/oauth/mail/:provider/callback",
	async (req: Request, res: Response) => {
		const provider = mailOAuthProvider(req.params.provider);
		if (!provider) {
			return plainError(
				res,
				404,
				`Sign-in with "${req.params.provider}" is not available on this server.`,
			);
		}
		const pending = readPending(req);
		res.clearCookie(STATE_COOKIE, { path: "/oauth/mail" });
		const state = typeof req.query.state === "string" ? req.query.state : "";
		if (
			!pending ||
			pending.provider !== provider.id ||
			!state ||
			!sameText(pending.state, state)
		) {
			return plainError(
				res,
				400,
				"This sign-in link expired or was opened in another browser. Start again.",
			);
		}
		const fail = (message: string) =>
			finish(res, pending.redirect, { error: message });

		if (typeof req.query.error === "string") {
			return fail(
				req.query.error === "access_denied"
					? "Sign-in was cancelled"
					: `Sign-in failed: ${req.query.error}`,
			);
		}
		const code = typeof req.query.code === "string" ? req.query.code : "";
		if (!code) return fail("Sign-in failed: no authorization code");

		try {
			const tokens = await requestTokens(provider, {
				grant_type: "authorization_code",
				code,
				redirect_uri: callbackUrl(req, provider.id),
				code_verifier: pending.verifier,
			});
			const claims = idTokenClaims(tokens.id_token);
			const email = String(
				claims.email ?? claims.preferred_username ?? "",
			).trim();
			if (!email || !email.includes("@")) {
				return fail(
					`${provider.label} did not share the account's email address`,
				);
			}
			if (provider.id === "google" && claims.email_verified !== true) {
				return fail("This Google account's email address is not verified");
			}
			if (!tokens.refresh_token) {
				return fail(
					`${provider.label} did not grant offline access; remove the app from your account and try again`,
				);
			}
			// The ID token names the user; only a real mailbox login proves this
			// token opens *that* mailbox (and not just any account's).
			if (!(await canOpenMailbox(provider, email, tokens.access_token))) {
				return fail(
					`${provider.label} signed you in, but IMAP access to ${email} was refused. Check that IMAP is enabled for the mailbox.`,
				);
			}

			const existing = await imapBaseService.findAccountByLogin(email);
			if (existing && existing.imap_host.toLowerCase() !== provider.imap.host) {
				return fail(
					`${email} is already connected through ${existing.imap_host}. Remove that connection first.`,
				);
			}

			const displayName =
				typeof claims.name === "string" ? claims.name : undefined;
			const account = await imapBaseService.saveOAuthAccount({
				existing,
				email,
				displayName,
				provider,
				tokens: tokenColumns(tokens),
			});

			await activeAccounts.markActive(account.id);

			// Warm the folder list, as password login does; sign-in still succeeds without it.
			try {
				await imapBaseService.loginUser(
					imapBaseService.configDTO(account) as ImapRequestBody,
					account.id,
				);
			} catch (syncError) {
				Logging.dev(
					`[mail-oauth] first sync for ${email} failed: ${(syncError as Error | null)?.message}`,
				);
			}

			const domain = MiscellaneousHelper.getOnlyDomainFromEmail(email);
			const token = utils.signJWT(
				{
					display_name: account.display_name,
					mid: account.id,
					email: account.imap_username,
					domain_name: domain,
					role: AppRoles.USER,
				},
				`${account.id}`,
				"60d",
			);
			res.cookie("access_token", token, {
				httpOnly: true,
				secure: __CONFIG__.APP.APP_ENV === "PROD",
				sameSite: __CONFIG__.APP.APP_ENV === "PROD" ? "none" : "strict",
				maxAge: LOGIN_TTL_MS,
				expires: new Date(Date.now() + LOGIN_TTL_MS),
			});
			return finish(res, pending.redirect, {
				token,
				mid: String(account.id),
				email: account.imap_username,
				provider: provider.id,
			});
		} catch (error) {
			Logging.dev(
				`[mail-oauth] ${provider.id} callback failed: ${(error as Error | null)?.message}`,
			);
			return fail(`Sign-in with ${provider.label} failed. Try again.`);
		}
	},
);

export default router;
