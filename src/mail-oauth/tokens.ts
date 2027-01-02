import { ImapUsersEmailConnectionEntity } from "@/factory/entities/imap.entity";
import { InjectRepository } from "@/factory/typeorm";
import { Logging } from "@/logs";
import { encryptSecret } from "@/utils/helpers/security";
import {
	type ProviderTokens,
	mailOAuthProvider,
	requestTokens,
} from "./providers";

const accounts = InjectRepository(ImapUsersEmailConnectionEntity);

/** Refresh when the access token has less than this left. */
const REFRESH_MARGIN_MS = 5 * 60_000;

/** One refresh per account at a time; concurrent callers share it. */
const inFlight = new Map<number, Promise<string>>();

/** Columns to write for freshly issued tokens (encrypted: update() skips entity hooks). */
export function tokenColumns(tokens: ProviderTokens) {
	const expiresIn = Number(tokens.expires_in) || 3600;
	return {
		oauth_access_token: encryptSecret(tokens.access_token),
		oauth_expires_at: new Date(Date.now() + expiresIn * 1000),
		// Providers may rotate the refresh token; keep the old one otherwise.
		...(tokens.refresh_token
			? { oauth_refresh_token: encryptSecret(tokens.refresh_token) }
			: {}),
	};
}

async function refresh(accountId: number): Promise<string> {
	const account = await accounts.findOne({ where: { id: accountId } });
	if (!account || account.auth_type !== "oauth2") {
		throw new Error("This account does not sign in with OAuth");
	}
	const expiresAt = account.oauth_expires_at?.getTime() ?? 0;
	if (
		account.oauth_access_token &&
		expiresAt - Date.now() > REFRESH_MARGIN_MS
	) {
		return account.oauth_access_token;
	}

	const provider = account.oauth_provider
		? mailOAuthProvider(account.oauth_provider)
		: null;
	if (!provider) {
		throw new Error(
			`Sign-in with ${account.oauth_provider ?? "OAuth"} is not configured on this server`,
		);
	}
	if (!account.oauth_refresh_token) {
		throw new Error(
			`Sign in with ${provider.label} again to reconnect this mailbox`,
		);
	}

	try {
		const tokens = await requestTokens(provider, {
			grant_type: "refresh_token",
			refresh_token: account.oauth_refresh_token,
			...(provider.refreshScope ? { scope: provider.refreshScope } : {}),
		});
		await accounts.update(account.id, {
			...tokenColumns(tokens),
			sync_error: null as never,
		});
		return tokens.access_token;
	} catch (error) {
		if ((error as { code?: unknown } | null)?.code === "invalid_grant") {
			// The user revoked access or the refresh token expired: say so once.
			await accounts
				.update(account.id, {
					imap_configured: false,
					sync_error: `${provider.label} access was revoked or expired; sign in again`,
				})
				.catch(() => undefined);
			throw new Error(
				`Sign in with ${provider.label} again to reconnect this mailbox`,
			);
		}
		Logging.dev(
			`[mail-oauth] refresh for account ${account.id} failed: ${(error as Error | null)?.message}`,
		);
		throw error;
	}
}

/**
 * A usable access token for an OAuth account: the stored one while it has
 * more than five minutes left, otherwise a refreshed one (persisted, with
 * the refresh token rotated when the provider returns a new one).
 */
export function getFreshAccessToken(accountId: number): Promise<string> {
	const running = inFlight.get(accountId);
	if (running) return running;
	const next = refresh(accountId).finally(() => inFlight.delete(accountId));
	inFlight.set(accountId, next);
	return next;
}
