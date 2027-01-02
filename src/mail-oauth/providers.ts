import { __CONFIG__ } from "@/app/config";
import type { MailOAuthProvider } from "@/factory/entities/imap.entity";

/** Everything needed to sign in with one provider and reach its mailbox. */
export interface MailOAuthProviderConfig {
	id: MailOAuthProvider;
	label: string;
	clientId: string;
	clientSecret: string;
	authorizeUrl: string;
	tokenUrl: string;
	scope: string;
	/** Extra authorize parameters (offline access, consent). */
	authorizeParams: Record<string, string>;
	/** Sent with refresh requests (Microsoft wants the scope again). */
	refreshScope?: string;
	imap: { host: string; port: number; secure: boolean };
	smtp: { host: string; port: number; secure: boolean };
}

export function mailOAuthProvider(id: string): MailOAuthProviderConfig | null {
	const env = __CONFIG__.MAIL_OAUTH;
	if (id === "google") {
		if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null;
		return {
			id: "google",
			label: "Google",
			clientId: env.GOOGLE_CLIENT_ID,
			clientSecret: env.GOOGLE_CLIENT_SECRET,
			authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
			tokenUrl: "https://oauth2.googleapis.com/token",
			scope: "https://mail.google.com/ openid email profile",
			// A refresh token is only issued with offline access, and only on consent.
			authorizeParams: { access_type: "offline", prompt: "consent" },
			imap: { host: "imap.gmail.com", port: 993, secure: true },
			smtp: { host: "smtp.gmail.com", port: 465, secure: true },
		};
	}
	if (id === "microsoft") {
		if (!env.MS_CLIENT_ID || !env.MS_CLIENT_SECRET) return null;
		const tenant = encodeURIComponent(env.MS_TENANT || "common");
		const scope =
			"offline_access openid email profile https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send";
		return {
			id: "microsoft",
			label: "Microsoft",
			clientId: env.MS_CLIENT_ID,
			clientSecret: env.MS_CLIENT_SECRET,
			authorizeUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
			tokenUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
			scope,
			authorizeParams: { prompt: "select_account" },
			refreshScope: scope,
			imap: { host: "outlook.office365.com", port: 993, secure: true },
			// Port 587 with STARTTLS (required, see smtp.helper).
			smtp: { host: "smtp.office365.com", port: 587, secure: false },
		};
	}
	return null;
}

export interface ProviderTokens {
	access_token: string;
	refresh_token?: string;
	expires_in?: number;
	id_token?: string;
}

/** POST a form to a provider's token endpoint and return its JSON. */
export async function requestTokens(
	provider: MailOAuthProviderConfig,
	form: Record<string, string>,
): Promise<ProviderTokens> {
	const response = await fetch(provider.tokenUrl, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: new URLSearchParams({
			client_id: provider.clientId,
			client_secret: provider.clientSecret,
			...form,
		}),
		signal: AbortSignal.timeout(15_000),
	});
	const body = (await response.json().catch(() => ({}))) as Record<
		string,
		unknown
	>;
	if (!response.ok || typeof body.access_token !== "string") {
		const reason =
			typeof body.error === "string" ? body.error : `HTTP ${response.status}`;
		const error = new Error(
			`${provider.label} token request failed: ${reason}`,
		);
		(error as Error & { code?: string }).code = String(body.error ?? "");
		throw error;
	}
	return body as unknown as ProviderTokens;
}

/**
 * Claims of an ID token received straight from the provider's token endpoint
 * over TLS. OpenID Connect allows skipping the signature check in that case
 * (Core 3.1.3.7); the token is never accepted from the browser.
 */
export function idTokenClaims(
	idToken: string | undefined,
): Record<string, unknown> {
	if (!idToken) return {};
	const payload = idToken.split(".")[1];
	if (!payload) return {};
	try {
		return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
	} catch {
		return {};
	}
}
