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
 * A personal access token that lets an MCP client act as one mailbox.
 * Only the SHA-256 of the token is stored, so a database leak does not
 * hand out working tokens.
 */
@Entity("mcp_tokens")
export class McpTokenEntity {
	@PrimaryGeneratedColumn()
	id!: number;

	@Index()
	@Column({ type: "int" })
	connection_id!: number;

	@ManyToOne(() => ImapUsersEmailConnectionEntity, { onDelete: "CASCADE" })
	@JoinColumn({ name: "connection_id" })
	connection?: ImapUsersEmailConnectionEntity;

	@Column({ type: "varchar", length: 100 })
	name!: string;

	@Index({ unique: true })
	@Column({ type: "varchar", length: 64 })
	token_hash!: string;

	/** First characters of the token, so people can tell their tokens apart. */
	@Column({ type: "varchar", length: 16 })
	token_prefix!: string;

	/** Set when an OAuth app (not the user) obtained this token. */
	@Column({ type: "varchar", length: 64, nullable: true })
	client_id!: string | null;

	@Column({ type: "timestamp", nullable: true })
	expires_at!: Date | null;

	@Column({ type: "timestamp", nullable: true })
	last_used_at!: Date | null;

	@CreateDateColumn()
	created_at!: Date;
}
