import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Threading headers on stored messages and per-account web app settings.
 * Idempotent, like the previous migration.
 */
export class ThreadingHeadersAndSettings1798416000000
	implements MigrationInterface
{
	name = "ThreadingHeadersAndSettings1798416000000";

	public async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(
			`ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "in_reply_to" varchar(998) NULL`,
		);
		await queryRunner.query(
			`ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "message_references" jsonb NOT NULL DEFAULT '[]'`,
		);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "user_settings" (
				"id" SERIAL PRIMARY KEY,
				"connection_id" integer NOT NULL
					REFERENCES "email_connections"("id") ON DELETE CASCADE,
				"section" varchar(32) NOT NULL,
				"data" jsonb NOT NULL DEFAULT '{}',
				"created_at" timestamp NOT NULL DEFAULT now(),
				"updated_at" timestamp NOT NULL DEFAULT now()
			)
		`);
		const index = queryRunner.connection.namingStrategy.indexName(
			"user_settings",
			["connection_id", "section"],
		);
		await queryRunner.query(
			`CREATE UNIQUE INDEX IF NOT EXISTS "${index}" ON "user_settings" ("connection_id", "section")`,
		);
	}

	public async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP TABLE IF EXISTS "user_settings"`);
		await queryRunner.query(
			`ALTER TABLE "messages" DROP COLUMN IF EXISTS "message_references"`,
		);
		await queryRunner.query(
			`ALTER TABLE "messages" DROP COLUMN IF EXISTS "in_reply_to"`,
		);
	}
}
