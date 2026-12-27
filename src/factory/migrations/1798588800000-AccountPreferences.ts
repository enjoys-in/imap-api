import type { MigrationInterface, QueryRunner } from "typeorm";

export class AccountPreferences1798588800000 implements MigrationInterface {
	name = "AccountPreferences1798588800000";

	public async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "account_preferences" (
				"connection_id" integer PRIMARY KEY
					REFERENCES "email_connections"("id") ON DELETE CASCADE,
				"settings" jsonb NOT NULL DEFAULT '{}',
				"revision" integer NOT NULL DEFAULT 0,
				"created_at" timestamp NOT NULL DEFAULT now(),
				"updated_at" timestamp NOT NULL DEFAULT now()
			)
		`);
	}

	public async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP TABLE IF EXISTS "account_preferences"`);
	}
}
