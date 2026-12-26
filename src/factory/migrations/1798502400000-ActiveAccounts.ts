import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Tracks which mailboxes are in use so they can be reconnected after a
 * restart. Idempotent, like the previous migrations.
 */
export class ActiveAccounts1798502400000 implements MigrationInterface {
	name = "ActiveAccounts1798502400000";

	public async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(
			`ALTER TABLE "email_connections" ADD COLUMN IF NOT EXISTS "is_active" boolean NOT NULL DEFAULT false`,
		);
		await queryRunner.query(
			`ALTER TABLE "email_connections" ADD COLUMN IF NOT EXISTS "last_login_at" timestamp NULL`,
		);
		await queryRunner.query(
			`ALTER TABLE "email_connections" ADD COLUMN IF NOT EXISTS "last_seen_at" timestamp NULL`,
		);
		await queryRunner.query(
			`CREATE INDEX IF NOT EXISTS "IDX_email_connections_active" ON "email_connections" ("is_active", "last_seen_at")`,
		);
	}

	public async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(
			`DROP INDEX IF EXISTS "IDX_email_connections_active"`,
		);
		await queryRunner.query(
			`ALTER TABLE "email_connections" DROP COLUMN IF EXISTS "last_seen_at"`,
		);
		await queryRunner.query(
			`ALTER TABLE "email_connections" DROP COLUMN IF EXISTS "last_login_at"`,
		);
		await queryRunner.query(
			`ALTER TABLE "email_connections" DROP COLUMN IF EXISTS "is_active"`,
		);
	}
}
