import {
	Column,
	CreateDateColumn,
	Entity,
	JoinColumn,
	OneToOne,
	PrimaryColumn,
	UpdateDateColumn,
} from "typeorm";
import type { PreferenceObject } from "@/handlers/helpers/preferences.helper";
import { ImapUsersEmailConnectionEntity } from "./imap.entity";

@Entity("account_preferences")
export class AccountPreferencesEntity {
	@PrimaryColumn({ type: "int" })
	connection_id!: number;

	@OneToOne(() => ImapUsersEmailConnectionEntity, { onDelete: "CASCADE" })
	@JoinColumn({ name: "connection_id" })
	connection!: ImapUsersEmailConnectionEntity;

	@Column({ type: "jsonb", default: () => "'{}'" })
	settings!: PreferenceObject;

	@Column({ type: "int", default: 0 })
	revision!: number;

	@CreateDateColumn({ name: "created_at" })
	created_at!: Date;

	@UpdateDateColumn({ name: "updated_at" })
	updated_at!: Date;
}
