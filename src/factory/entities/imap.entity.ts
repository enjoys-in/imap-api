import { __CONFIG__ } from "@/app/config";
import { Logging } from "@/logs";
import { decryptSecret, encryptSecret } from "@/utils/helpers/security";
import {
	AfterInsert,
	AfterLoad,
	AfterUpdate,
	BeforeInsert,
	BeforeUpdate,
	Column,
	CreateDateColumn,
	Entity,
	Index,
	PrimaryGeneratedColumn,
	UpdateDateColumn,
} from "typeorm";

export type MailAuthType = "password" | "oauth2";
export type MailOAuthProvider = "google" | "microsoft";

/** Columns that hold secrets: encrypted at rest, plaintext in memory. */
const SECRET_COLUMNS = [
	"imap_password",
	"smtp_password",
	"oauth_refresh_token",
	"oauth_access_token",
] as const;

type SecretColumn = (typeof SECRET_COLUMNS)[number];

/**
 * One row per login name, ignoring case: a unique index on
 * LOWER(imap_username), created by the ImapHardening migration. TypeORM
 * cannot map an expression index back to this entity, so schema sync must
 * leave it alone (synchronize: false); otherwise every DEV boot would try to
 * create it again and fail with "relation already exists".
 */
@Index("UQ_email_connections_imap_username", { synchronize: false })
@Entity("email_connections")
export class ImapUsersEmailConnectionEntity {
	@PrimaryGeneratedColumn()
	id!: number;

	@Column({ nullable: true })
	display_name!: string;

	// IMAP Config
	@Column()
	imap_host!: string;

	@Column()
	imap_port!: number;

	@Column({ default: false })
	imap_secure!: boolean;

	@Column()
	imap_username!: string;

	@Column()
	imap_password!: string;

	// SMTP Config
	@Column()
	smtp_host!: string;

	@Column()
	smtp_port!: number;

	@Column({ default: false })
	smtp_secure!: boolean;

	@Column()
	smtp_username!: string;

	@Column()
	smtp_password!: string;

	// Sign-in method. "oauth2" accounts authenticate IMAP and SMTP with XOAUTH2
	// access tokens (Gmail, Microsoft 365) and have empty passwords.
	@Column({ type: "varchar", length: 16, default: "password" })
	auth_type!: MailAuthType;

	@Column({ type: "varchar", length: 16, nullable: true })
	oauth_provider!: MailOAuthProvider | null;

	@Column({ type: "text", nullable: true })
	oauth_refresh_token!: string | null;

	@Column({ type: "text", nullable: true })
	oauth_access_token!: string | null;

	@Column({ type: "timestamp", nullable: true })
	oauth_expires_at!: Date | null;

	@Column({ default: true })
	first_time_setup!: boolean;

	// Flags & Sync Info
	@Column({ default: false })
	uses_same_credentials!: boolean;

	@Column({ type: "timestamp", nullable: true })
	last_synced_at!: Date;

	@Column({ nullable: true })
	sync_error!: string;

	@Column({ default: false })
	imap_configured!: boolean;

	@Column({ default: false })
	smtp_configured!: boolean;

	/** Signed in recently: reconnected automatically when the server restarts. */
	@Column({ default: false })
	is_active!: boolean;

	@Column({ type: "timestamp", nullable: true })
	last_login_at!: Date | null;

	/** Last request that used this mailbox (updated at most every few minutes). */
	@Column({ type: "timestamp", nullable: true })
	last_seen_at!: Date | null;

	@CreateDateColumn({ name: "created_at" })
	created_at!: Date;

	@UpdateDateColumn({ name: "updated_at" })
	updated_at!: Date;

	/**
	 * Encrypt secrets just before they are written. Idempotent: values that
	 * are already in the v2 format are left alone, so saving an entity twice
	 * never double-encrypts.
	 */
	@BeforeInsert()
	@BeforeUpdate()
	private encryptInfo() {
		for (const column of SECRET_COLUMNS) {
			const value = this[column];
			if (typeof value === "string") {
				(this as Record<SecretColumn, string | null>)[column] =
					encryptSecret(value);
			}
		}
	}

	/**
	 * Decrypt after loading, and again after a save so the in-memory entity
	 * holds plaintext (the before-write hook replaced it with ciphertext).
	 * Legacy CryptoJS values still decrypt and are re-encrypted as v2 on the
	 * next save.
	 */
	@AfterLoad()
	@AfterInsert()
	@AfterUpdate()
	private decryptInfo(): void {
		for (const column of SECRET_COLUMNS) {
			const value = this[column];
			if (typeof value !== "string") continue;
			try {
				(this as Record<SecretColumn, string | null>)[column] = decryptSecret(
					value,
					__CONFIG__.SECRETS.APP_SECRET,
				);
			} catch (error) {
				// Wrong ENCRYPTION_KEY or a damaged value. Keep the ciphertext:
				// throwing here would break every query that loads this row, and
				// blanking it would let the next save destroy the secret. The
				// mail server simply rejects it as a password.
				Logging.error(
					`[email_connections] Could not decrypt ${column} for account ${this.id}: ${(error as Error | null)?.message ?? error}`,
				);
			}
		}
	}
}
