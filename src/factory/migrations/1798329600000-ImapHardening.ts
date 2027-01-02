import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Schema for the IMAP hardening, threads and mail OAuth work. DEV gets this
 * through synchronize; production runs this migration. Every step is
 * idempotent, so it is safe on a database DEV synchronize already touched.
 */
export class ImapHardening1798329600000 implements MigrationInterface {
	name = "ImapHardening1798329600000";

	public async up(queryRunner: QueryRunner): Promise<void> {
		// ── email_connections: mail OAuth (XOAUTH2) ──
		await queryRunner.query(
			`ALTER TABLE "email_connections" ADD COLUMN IF NOT EXISTS "auth_type" varchar(16) NOT NULL DEFAULT 'password'`,
		);
		await queryRunner.query(
			`ALTER TABLE "email_connections" ADD COLUMN IF NOT EXISTS "oauth_provider" varchar(16) NULL`,
		);
		await queryRunner.query(
			`ALTER TABLE "email_connections" ADD COLUMN IF NOT EXISTS "oauth_refresh_token" text NULL`,
		);
		await queryRunner.query(
			`ALTER TABLE "email_connections" ADD COLUMN IF NOT EXISTS "oauth_access_token" text NULL`,
		);
		await queryRunner.query(
			`ALTER TABLE "email_connections" ADD COLUMN IF NOT EXISTS "oauth_expires_at" timestamp NULL`,
		);

		// ── email_connections: one account per login name, ignoring case ──
		const duplicates: { login: string; count: string }[] =
			await queryRunner.query(
				`SELECT LOWER("imap_username") AS login, COUNT(*) AS count
			   FROM "email_connections"
			  GROUP BY LOWER("imap_username")
			 HAVING COUNT(*) > 1`,
			);
		if (duplicates.length > 0) {
			throw new Error(
				`email_connections has logins that differ only by letter case; merge or delete them, then rerun: ${duplicates
					.map((row) => `${row.login} (${row.count})`)
					.join(", ")}`,
			);
		}
		// DEV synchronize may have created a case-sensitive index under this name.
		await queryRunner.query(
			`DROP INDEX IF EXISTS "UQ_email_connections_imap_username"`,
		);
		await queryRunner.query(
			`CREATE UNIQUE INDEX "UQ_email_connections_imap_username" ON "email_connections" (LOWER("imap_username"))`,
		);

		// ── oauth_grants: remember whether the client sent redirect_uri ──
		await queryRunner.query(
			`ALTER TABLE "oauth_grants" ADD COLUMN IF NOT EXISTS "redirect_uri_explicit" boolean NULL`,
		);

		// ── mailboxes: UIDNEXT is a 32-bit unsigned value ──
		await queryRunner.query(
			`ALTER TABLE "mailboxes" ALTER COLUMN "uid_next" TYPE bigint USING "uid_next"::bigint`,
		);
		// CONDSTORE baseline: HIGHESTMODSEQ the stored rows were last reconciled at.
		await queryRunner.query(
			`ALTER TABLE "mailboxes" ADD COLUMN IF NOT EXISTS "synced_modseq" varchar(100) NULL`,
		);

		// ── push_subscriptions: one subscription per account per browser ──
		const naming = queryRunner.connection.namingStrategy;
		const endpointIndex = naming.indexName("push_subscriptions", ["endpoint"]);
		const pairIndex = naming.indexName("push_subscriptions", [
			"connection_id",
			"endpoint",
		]);
		// Drop whatever unique index covers endpoint alone (its old name was generated).
		await queryRunner.query(`
			DO $$
			DECLARE idx record;
			BEGIN
				FOR idx IN
					SELECT i.relname AS name
					  FROM pg_index x
					  JOIN pg_class i ON i.oid = x.indexrelid
					  JOIN pg_class t ON t.oid = x.indrelid
					  JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY (x.indkey)
					 WHERE t.relname = 'push_subscriptions'
					   AND x.indisunique AND NOT x.indisprimary
					   AND x.indnatts = 1 AND a.attname = 'endpoint'
				LOOP
					EXECUTE format('DROP INDEX IF EXISTS %I', idx.name);
				END LOOP;
			END $$;
		`);
		await queryRunner.query(
			`CREATE INDEX IF NOT EXISTS "${endpointIndex}" ON "push_subscriptions" ("endpoint")`,
		);
		await queryRunner.query(
			`CREATE UNIQUE INDEX IF NOT EXISTS "${pairIndex}" ON "push_subscriptions" ("connection_id", "endpoint")`,
		);
	}

	public async down(queryRunner: QueryRunner): Promise<void> {
		const naming = queryRunner.connection.namingStrategy;
		const endpointIndex = naming.indexName("push_subscriptions", ["endpoint"]);
		const pairIndex = naming.indexName("push_subscriptions", [
			"connection_id",
			"endpoint",
		]);
		await queryRunner.query(`DROP INDEX IF EXISTS "${pairIndex}"`);
		await queryRunner.query(`DROP INDEX IF EXISTS "${endpointIndex}"`);
		// Fails if one browser now holds subscriptions for several accounts.
		await queryRunner.query(
			`CREATE UNIQUE INDEX IF NOT EXISTS "${endpointIndex}" ON "push_subscriptions" ("endpoint")`,
		);

		await queryRunner.query(
			`ALTER TABLE "mailboxes" DROP COLUMN IF EXISTS "synced_modseq"`,
		);
		await queryRunner.query(
			`ALTER TABLE "mailboxes" ALTER COLUMN "uid_next" TYPE integer USING LEAST("uid_next", 2147483647)::integer`,
		);
		await queryRunner.query(
			`ALTER TABLE "oauth_grants" DROP COLUMN IF EXISTS "redirect_uri_explicit"`,
		);
		await queryRunner.query(
			`DROP INDEX IF EXISTS "UQ_email_connections_imap_username"`,
		);
		for (const column of [
			"oauth_expires_at",
			"oauth_access_token",
			"oauth_refresh_token",
			"oauth_provider",
			"auth_type",
		]) {
			await queryRunner.query(
				`ALTER TABLE "email_connections" DROP COLUMN IF EXISTS "${column}"`,
			);
		}
	}
}
