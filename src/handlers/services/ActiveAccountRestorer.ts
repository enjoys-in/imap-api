import { Logging } from "@/logs";
import { AppEvents } from "@/utils/services/Events";
import { formatImapError } from "../helpers/error.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import { activeAccounts } from "./activeAccounts";

/** Reconnect accounts used within this many days. */
const WINDOW_DAYS = 14;
/** Upper bound on accounts reconnected at boot. */
const LIMIT = 500;
const CONCURRENCY = 4;
/** Let the server finish booting (DB, Redis) before opening IMAP connections. */
const START_DELAY_MS = 5_000;

function isAuthFailure(error: unknown): boolean {
	const e = error as {
		authenticationFailed?: boolean;
		message?: string;
	} | null;
	return (
		Boolean(e?.authenticationFailed) ||
		/AUTHENTICATIONFAILED|authentication failed|invalid credentials|login failed/i.test(
			String(e?.message ?? ""),
		)
	);
}

/**
 * After a restart, reconnects every mailbox that was in use: the stored
 * credentials are decrypted (entity hooks) and the IMAP instance is created
 * and authenticated, so live sync, filters and push resume without waiting
 * for the user's next request. Rejected credentials mark the account
 * inactive (the user must sign in again); network errors keep it active.
 */
async function restoreActiveAccounts(): Promise<void> {
	const accounts = await activeAccounts.restorable(WINDOW_DAYS, LIMIT);
	if (accounts.length === 0) return;
	Logging.dev(
		`[ActiveAccounts] reconnecting ${accounts.length} active mailbox(es)`,
	);
	let restored = 0;
	let next = 0;
	const worker = async () => {
		while (next < accounts.length) {
			const account = accounts[next++];
			try {
				await getAuthenticatedImapService(account.imap_username, account.id);
				restored++;
			} catch (error) {
				const message = formatImapError(error);
				if (isAuthFailure(error)) {
					await activeAccounts.markInactive(
						account.id,
						`Sign in again: ${message}`,
					);
				}
				Logging.dev(
					`[ActiveAccounts] ${account.imap_username}: ${message}`,
					"error",
				);
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(CONCURRENCY, accounts.length) }, worker),
	);
	Logging.dev(`[ActiveAccounts] reconnected ${restored}/${accounts.length}`);
}

AppEvents.on("start", () => {
	setTimeout(() => {
		restoreActiveAccounts().catch((error) =>
			Logging.dev(
				`[ActiveAccounts] restore failed: ${error?.message ?? error}`,
				"error",
			),
		);
	}, START_DELAY_MS).unref();
});
