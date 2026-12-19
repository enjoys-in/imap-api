import {
	Column,
	CreateDateColumn,
	Entity,
	Index,
	PrimaryGeneratedColumn,
} from "typeorm";

/** An app (Claude, ChatGPT, …) that registered itself to ask users for access. Public client, PKCE only. */
@Entity("oauth_clients")
export class OAuthClientEntity {
	@PrimaryGeneratedColumn()
	id!: number;

	@Index({ unique: true })
	@Column({ type: "varchar", length: 64 })
	client_id!: string;

	@Column({ type: "varchar", length: 200 })
	client_name!: string;

	/** Exact redirect URIs the client registered. Anything else is refused. */
	@Column({ type: "simple-json" })
	redirect_uris!: string[];

	@CreateDateColumn()
	created_at!: Date;
}
