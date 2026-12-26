import { ImapUsersEmailConnectionEntity } from "@/factory/entities";
import { InjectRepository } from "@/factory/typeorm";
import { Logging } from "@/logs";

/** last_seen_at is written at most this often per account. */
const TOUCH_INTERVAL_MS = 5 * 60_000;
const lastTouched = new Map<number, number>();

function repo() {
	return InjectRepository(ImapUsersEmailConnectionEntity);
}

const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

function toId(id: number | string | undefined | null): number | null {
	const n = Number(id);
	return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Which mailboxes are in use. Login, setup and OAuth sign-in mark an account
 * active; requests keep last_seen_at fresh; logout and rejected credentials
 * mark it inactive. ActiveAccountRestorer reconnects active accounts on boot.
 * Failures here are logged and never break the request that triggered them.
 */
export const activeAccounts = {
	async markActive(id: number | string | undefined | null): Promise<void> {
		const mid = toId(id);
		if (!mid) return;
		const now = new Date();
		lastTouched.set(mid, now.getTime());
		try {
			await repo().update(mid, {
				is_active: true,
				last_login_at: now,
				last_seen_at: now,
				sync_error: null as unknown as string,
			});
		} catch (error) {
			Logging.dev(
				`[ActiveAccounts] markActive ${mid} failed: ${messageOf(error)}`,
				"error",
			);
		}
	},

	async markInactive(
		id: number | string | undefined | null,
		reason?: string,
	): Promise<void> {
		const mid = toId(id);
		if (!mid) return;
		lastTouched.delete(mid);
		try {
			await repo().update(mid, {
				is_active: false,
				...(reason ? { sync_error: reason.slice(0, 500) } : {}),
			});
		} catch (error) {
			Logging.dev(
				`[ActiveAccounts] markInactive ${mid} failed: ${messageOf(error)}`,
				"error",
			);
		}
	},

	/** Records use of the mailbox; cheap to call on every request. */
	touch(id: number | string | undefined | null): void {
		const mid = toId(id);
		if (!mid) return;
		const now = Date.now();
		if (now - (lastTouched.get(mid) ?? 0) < TOUCH_INTERVAL_MS) return;
		lastTouched.set(mid, now);
		void repo()
			.update(mid, { is_active: true, last_seen_at: new Date(now) })
			.catch((error: unknown) =>
				Logging.dev(
					`[ActiveAccounts] touch ${mid} failed: ${messageOf(error)}`,
					"error",
				),
			);
	},

	/** Active, configured accounts seen within the last `days` days, most recent first. */
	async restorable(
		days: number,
		limit: number,
	): Promise<ImapUsersEmailConnectionEntity[]> {
		const since = new Date(Date.now() - days * 86_400_000);
		return repo()
			.createQueryBuilder("u")
			.where("u.is_active = true")
			.andWhere("u.imap_configured = true")
			.andWhere(
				"COALESCE(u.last_seen_at, u.last_login_at, u.updated_at) >= :since",
				{ since },
			)
			.orderBy(
				"COALESCE(u.last_seen_at, u.last_login_at, u.updated_at)",
				"DESC",
			)
			.limit(limit)
			.getMany();
	},
};
