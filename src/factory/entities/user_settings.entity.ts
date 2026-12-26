import {
	Column,
	CreateDateColumn,
	Entity,
	Index,
	JoinColumn,
	ManyToOne,
	PrimaryGeneratedColumn,
	UpdateDateColumn,
} from "typeorm";
import { ImapUsersEmailConnectionEntity } from "./imap.entity";

/** Per-account web app settings, one JSON document per section. */
@Entity("user_settings")
@Index(["connection_id", "section"], { unique: true })
export class UserSettingsEntity {
	@PrimaryGeneratedColumn()
	id!: number;

	@Column({ type: "int" })
	connection_id!: number;

	@ManyToOne(() => ImapUsersEmailConnectionEntity, { onDelete: "CASCADE" })
	@JoinColumn({ name: "connection_id" })
	connection!: ImapUsersEmailConnectionEntity;

	/** "general", "mail", the filter sections ("rules", "junk", "screener", "muted") or "filter_state". */
	@Column({ type: "varchar", length: 32 })
	section!: string;

	@Column({ type: "jsonb", default: () => "'{}'" })
	data!: Record<string, unknown> | unknown[];

	@CreateDateColumn({ name: "created_at" })
	created_at!: Date;

	@UpdateDateColumn({ name: "updated_at" })
	updated_at!: Date;
}
