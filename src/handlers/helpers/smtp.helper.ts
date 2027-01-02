import type { ImapUsersEmailConnectionEntity } from "@/factory/entities/imap.entity";
import { getFreshAccessToken } from "@/mail-oauth/tokens";
import { createTransport } from "nodemailer";

/**
 * The account fields an SMTP transport needs: an account entity, or the
 * imapBaseService.configDTO() built from one (which carries getAccessToken).
 */
export type SmtpAccount = Pick<
	ImapUsersEmailConnectionEntity,
	| "imap_username"
	| "smtp_host"
	| "smtp_port"
	| "smtp_secure"
	| "smtp_username"
	| "smtp_password"
> & {
	id?: number;
	auth_type?: "password" | "oauth2";
	getAccessToken?: () => Promise<string>;
};

async function accessTokenFor(account: SmtpAccount): Promise<string> {
	if (account.getAccessToken) return account.getAccessToken();
	if (account.id) return getFreshAccessToken(account.id);
	throw new Error(
		`No access token source for ${account.imap_username}; sign in again`,
	);
}

/**
 * One place that builds the outbound SMTP transport for an account, so
 * sending, vacation replies and any future sender authenticate the same way.
 * OAuth accounts (Gmail, Microsoft 365) authenticate with XOAUTH2.
 */
export async function createSmtpTransport(account: SmtpAccount) {
	const user = account.smtp_username || account.imap_username;
	const secure = Boolean(account.smtp_secure);
	if (!account.smtp_host) {
		throw new Error(
			`No SMTP server is set for ${account.imap_username}. Add one in Settings.`,
		);
	}
	const base = {
		host: account.smtp_host,
		port: Number(account.smtp_port) || (secure ? 465 : 587),
		secure,
		connectionTimeout: 30_000,
	};

	if (account.auth_type === "oauth2") {
		return createTransport({
			...base,
			// Microsoft's 587 must upgrade with STARTTLS before the token is sent.
			requireTLS: !secure,
			auth: {
				type: "OAuth2",
				user,
				accessToken: await accessTokenFor(account),
			},
		});
	}

	return createTransport({
		...base,
		auth: {
			user,
			// The entity decrypts on load, so this is plaintext.
			pass: account.smtp_password,
		},
	});
}
