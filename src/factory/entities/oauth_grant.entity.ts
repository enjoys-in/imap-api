import {
	Column,
	CreateDateColumn,
	Entity,
	Index,
	JoinColumn,
	ManyToOne,
	PrimaryGeneratedColumn,
} from "typeorm";
import { ImapUsersEmailConnectionEntity } from "./imap.entity";

/**
 * A single-use secret in the OAuth flow: an authorization code or a refresh token.
 * Only its SHA-256 is stored.
 */
@Entity("oauth_grants")
export class OAuthGrantEntity {
	@PrimaryGeneratedColumn()
	id!: number;

	/** "code" or "refresh". */
	@Column({ type: "varchar", length: 10 })
	kind!: string;

	@Index({ unique: true })
	@Column({ type: "varchar", length: 64 })
	token_hash!: string;

	@Index()
	@Column({ type: "varchar", length: 64 })
	client_id!: string;

	@Index()
	@Column({ type: "int" })
	connection_id!: number;

	@ManyToOne(() => ImapUsersEmailConnectionEntity, { onDelete: "CASCADE" })
	@JoinColumn({ name: "connection_id" })
	connection?: ImapUsersEmailConnectionEntity;

	/** Codes only: the redirect URI the code was issued for. */
	@Column({ type: "varchar", length: 2048, nullable: true })
	redirect_uri!: string | null;

	/**
	 * Codes only: whether the client sent redirect_uri in the authorization
	 * request. RFC 6749 §4.1.3 requires it at the token endpoint only then.
	 * Null on rows from before this column existed: compared as before.
	 */
	@Column({ type: "boolean", nullable: true })
	redirect_uri_explicit!: boolean | null;

	/** Codes only: the PKCE challenge the verifier must match. */
	@Column({ type: "varchar", length: 128, nullable: true })
	code_challenge!: string | null;

	@Column({ type: "varchar", length: 100, default: "mail" })
	scope!: string;

	@Column({ type: "timestamp" })
	expires_at!: Date;

	@Column({ type: "timestamp", nullable: true })
	used_at!: Date | null;

	@CreateDateColumn()
	created_at!: Date;
}
