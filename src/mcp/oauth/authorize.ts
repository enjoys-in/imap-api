import { createHash, timingSafeEqual } from "node:crypto";
import type { OAuthClientEntity } from "@/factory/entities";
import imapBaseService from "@/handlers/services/imapBaseService";
import type { Request, Response } from "express";
import { RateLimiterMemory, type RateLimiterRes } from "rate-limiter-flexible";
import { oauthClientService } from "./clients";
import { OAUTH, publicBaseUrl } from "./config";
import { oauthGrantService } from "./grants";

const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const FIVE_ATTEMPTS = { points: 5, duration: 15 * 60 };

/** Wrong-password guesses, counted per account and per address. Kept per process. */
const failuresByAccount = new RateLimiterMemory({
	keyPrefix: "oauth-acct",
	...FIVE_ATTEMPTS,
});
const failuresByAddress = new RateLimiterMemory({
	keyPrefix: "oauth-ip",
	points: 30,
	duration: 15 * 60,
});

const text = (value: unknown): string =>
	typeof value === "string" ? value : "";

const sha = (value: string) => createHash("sha256").update(value).digest();

const isBlocked = (result: RateLimiterRes | null) =>
	result !== null && result.remainingPoints <= 0;

/** Constant-time comparison that does not leak the length of the stored password. */
function samePassword(stored: string, typed: string): boolean {
	return timingSafeEqual(sha(stored), sha(typed));
}

export function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (char) => {
		const entities: Record<string, string> = {
			"&": "&amp;",
			"<": "&lt;",
			">": "&gt;",
			'"': "&quot;",
			"'": "&#39;",
		};
		return entities[char] ?? char;
	});
}

interface AuthorizeRequest {
	client: OAuthClientEntity;
	redirectUri: string;
	state: string;
	codeChallenge: string;
	resource: string;
	/** Set when the request is invalid but the redirect target is trusted, so the app can be told. */
	failure?: { error: string; description: string };
}

type Resolution =
	| { ok: true; request: AuthorizeRequest }
	| { ok: false; message: string };

/**
 * Checks an authorization request. Anything wrong with the client or the redirect
 * URI is shown to the user and never redirected, so this page cannot be used as an
 * open redirect. Other problems are reported back to the (now trusted) redirect URI.
 */
async function resolve(source: Record<string, unknown>): Promise<Resolution> {
	const client = await oauthClientService.find(source.client_id);
	if (!client) return { ok: false, message: "This app is not registered." };

	const requested = text(source.redirect_uri);
	const redirectUri =
		requested ||
		(client.redirect_uris.length === 1 ? client.redirect_uris[0] : "");
	if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
		return {
			ok: false,
			message: "The app asked to return to an address it did not register.",
		};
	}

	const request: AuthorizeRequest = {
		client,
		redirectUri,
		state: text(source.state),
		codeChallenge: text(source.code_challenge),
		resource: text(source.resource),
	};
	const scope = text(source.scope).split(/\s+/).filter(Boolean);

	if (text(source.response_type) !== "code") {
		request.failure = {
			error: "unsupported_response_type",
			description: "Only response_type=code is supported.",
		};
	} else if (
		text(source.code_challenge_method) !== "S256" ||
		!PKCE_CHALLENGE.test(request.codeChallenge)
	) {
		request.failure = {
			error: "invalid_request",
			description: "PKCE with code_challenge_method=S256 is required.",
		};
	} else if (scope.some((item) => item !== OAUTH.scope)) {
		request.failure = {
			error: "invalid_scope",
			description: `Only the "${OAUTH.scope}" scope is available.`,
		};
	}
	return { ok: true, request };
}

function redirectBack(
	req: Request,
	res: Response,
	request: AuthorizeRequest,
	params: Record<string, string>,
): void {
	const target = new URL(request.redirectUri);
	for (const [key, value] of Object.entries(params)) {
		target.searchParams.set(key, value);
	}
	if (request.state) target.searchParams.set("state", request.state);
	target.searchParams.set("iss", publicBaseUrl(req));
	res.redirect(302, target.toString());
}

/** Headers for pages that take a password: never cached, never framed, no scripts. */
function guard(res: Response): void {
	res.setHeader("Cache-Control", "no-store");
	res.setHeader("Pragma", "no-cache");
	res.setHeader("X-Frame-Options", "DENY");
	res.setHeader("Referrer-Policy", "no-referrer");
	res.setHeader(
		"Content-Security-Policy",
		"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
	);
}

const STYLE = `
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;background:#f4f5f7;color:#1b1f24;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:420px;background:#fff;border-radius:14px;padding:28px;box-shadow:0 1px 3px rgba(0,0,0,.08),0 8px 24px rgba(0,0,0,.06)}
h1{margin:0 0 4px;font-size:21px}p{margin:8px 0}.muted{color:#5b6570;font-size:14px}
label{display:block;margin:16px 0 4px;font-size:14px;font-weight:600}
input[type=email],input[type=password]{width:100%;padding:10px 12px;border:1px solid #c5ccd3;border-radius:8px;font:inherit}
input:focus{outline:2px solid #2f6feb;outline-offset:1px;border-color:#2f6feb}
.app{margin:16px 0;padding:12px 14px;background:#f4f5f7;border-radius:8px;font-size:15px}
.error{margin:14px 0 0;padding:10px 12px;background:#fdecea;color:#9b1c1c;border-radius:8px;font-size:14px}
.row{display:flex;gap:10px;margin-top:22px}button{flex:1;padding:11px 14px;border:0;border-radius:8px;font:inherit;font-weight:600;cursor:pointer}
.allow{background:#2f6feb;color:#fff}.deny{background:#e6e9ed;color:#1b1f24}
footer{margin-top:22px;text-align:center;color:#8a949e;font-size:12px}`;

function layout(title: string, body: string): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>${body}<footer>AirSend Mail · Powered by Enjoys</footer></main></body></html>`;
}

function renderError(res: Response, message: string, status = 400): void {
	guard(res);
	res
		.status(status)
		.type("html")
		.send(
			layout(
				"Cannot continue",
				`<h1>We couldn't continue</h1><p>${escapeHtml(message)}</p><p class="muted">Close this window and start again from the app.</p>`,
			),
		);
}

function renderForm(
	res: Response,
	request: AuthorizeRequest,
	source: Record<string, unknown>,
	options: { error?: string; email?: string; status?: number } = {},
): void {
	const hidden = [
		"client_id",
		"redirect_uri",
		"response_type",
		"code_challenge",
		"code_challenge_method",
		"state",
		"scope",
		"resource",
	]
		.map(
			(name) =>
				`<input type="hidden" name="${name}" value="${escapeHtml(text(source[name]))}">`,
		)
		.join("");
	// Shown so people can see where they will be sent, which exposes look-alike apps.
	const returnHost = escapeHtml(new URL(request.redirectUri).host);
	guard(res);
	res
		.status(options.status ?? 200)
		.type("html")
		.send(
			layout(
				"Sign in to AirSend Mail",
				`<h1>Sign in to AirSend Mail</h1>
<p class="muted">An app is asking to use your mailbox.</p>
<div class="app"><strong>${escapeHtml(request.client.client_name)}</strong> wants to ${escapeHtml(OAUTH.scopeDescription)}.<br><span class="muted">You will return to ${returnHost}</span></div>
${options.error ? `<div class="error" role="alert">${escapeHtml(options.error)}</div>` : ""}
<form method="post" action="/oauth/authorize" autocomplete="on">${hidden}
<label for="email">Email address</label><input id="email" name="email" type="email" autocomplete="username" required value="${escapeHtml(options.email ?? "")}">
<label for="password">Mail password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<div class="row"><button class="deny" name="action" value="deny" type="submit" formnovalidate>Cancel</button><button class="allow" name="action" value="allow" type="submit">Allow access</button></div>
</form>
<p class="muted">Only allow apps you trust. You can revoke access at any time.</p>`,
			),
		);
}

export async function showAuthorize(
	req: Request,
	res: Response,
): Promise<void> {
	const resolved = await resolve(req.query as Record<string, unknown>);
	if (!resolved.ok) return renderError(res, resolved.message);
	const { request } = resolved;
	if (request.failure) {
		return redirectBack(req, res, request, {
			error: request.failure.error,
			error_description: request.failure.description,
		});
	}
	renderForm(res, request, req.query as Record<string, unknown>);
}

export async function submitAuthorize(
	req: Request,
	res: Response,
): Promise<void> {
	const body = (req.body ?? {}) as Record<string, unknown>;
	const resolved = await resolve(body);
	if (!resolved.ok) return renderError(res, resolved.message);
	const { request } = resolved;
	if (request.failure) {
		return redirectBack(req, res, request, {
			error: request.failure.error,
			error_description: request.failure.description,
		});
	}
	if (text(body.action) === "deny") {
		return redirectBack(req, res, request, {
			error: "access_denied",
			error_description: "The user declined the request.",
		});
	}

	const email = text(body.email).trim();
	const password = text(body.password);
	const accountKey = email.toLowerCase();
	const addressKey = req.ip ?? "unknown";

	const [accountState, addressState] = await Promise.all([
		failuresByAccount.get(accountKey),
		failuresByAddress.get(addressKey),
	]);
	if (isBlocked(accountState) || isBlocked(addressState)) {
		return renderForm(res, request, body, {
			status: 429,
			email,
			error: "Too many failed attempts. Wait 15 minutes and try again.",
		});
	}

	const account =
		email && password
			? ((await imapBaseService.getUserEmail(email)) ??
				(await imapBaseService.getUserEmail(accountKey)))
			: null;
	// Compare even when there is no account, so timing does not reveal which emails exist.
	const matches = samePassword(
		account?.imap_password ?? "\u0000none",
		password,
	);

	if (!account || !matches) {
		await Promise.allSettled([
			failuresByAccount.consume(accountKey),
			failuresByAddress.consume(addressKey),
		]);
		return renderForm(res, request, body, {
			status: 401,
			email,
			error: "That email and password don't match.",
		});
	}

	await failuresByAccount.delete(accountKey);
	const code = await oauthGrantService.issue(
		"code",
		{
			clientId: request.client.client_id,
			connectionId: account.id,
			scope: OAUTH.scope,
			redirectUri: request.redirectUri,
			codeChallenge: request.codeChallenge,
		},
		OAUTH.codeTtlMs,
	);
	redirectBack(req, res, request, { code });
}
