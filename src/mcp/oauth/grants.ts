import { createHash, randomBytes } from "node:crypto";
import { McpTokenEntity, OAuthGrantEntity } from "@/factory/entities";
import { InjectRepository } from "@/factory/typeorm";
import { IsNull, LessThan } from "typeorm";

export type GrantKind = "code" | "refresh";

export interface GrantInput {
	clientId: string;
	connectionId: number;
	scope: string;
	redirectUri?: string;
	/** Whether the client sent redirect_uri itself (codes only). */
	redirectUriExplicit?: boolean;
	codeChallenge?: string;
}

const PREFIX: Record<GrantKind, string> = { code: "ac_", refresh: "rt_" };

const hash = (secret: string) =>
	createHash("sha256").update(secret).digest("hex");

export class OAuthGrantService {
	private get repo() {
		return InjectRepository(OAuthGrantEntity);
	}

	/** Stores a new single-use secret and returns it; only its hash is kept. */
	async issue(
		kind: GrantKind,
		input: GrantInput,
		ttlMs: number,
	): Promise<string> {
		await this.repo.delete({ expires_at: LessThan(new Date()) });
		const secret = `${PREFIX[kind]}${randomBytes(32).toString("base64url")}`;
		await this.repo.save(
			this.repo.create({
				kind,
				token_hash: hash(secret),
				client_id: input.clientId,
				connection_id: input.connectionId,
				redirect_uri: input.redirectUri ?? null,
				redirect_uri_explicit:
					input.redirectUriExplicit === undefined
						? null
						: input.redirectUriExplicit,
				code_challenge: input.codeChallenge ?? null,
				scope: input.scope,
				expires_at: new Date(Date.now() + ttlMs),
				used_at: null,
			}),
		);
		return secret;
	}

	/**
	 * Spends a code or refresh token exactly once.
	 *
	 * `clientId` is the client presenting the secret, and `accept` checks the
	 * rest of the request (redirect URI, PKCE). Both are checked BEFORE the
	 * secret is marked used, so someone holding a leaked code but not the
	 * verifier cannot burn it. Presenting an already-used secret from the same
	 * client means it leaked or was replayed, so everything that client holds
	 * for that account is revoked.
	 */
	async redeem(
		kind: GrantKind,
		secret: unknown,
		clientId: string,
		accept: (row: OAuthGrantEntity) => boolean = () => true,
	): Promise<OAuthGrantEntity | null> {
		if (typeof secret !== "string" || !secret.startsWith(PREFIX[kind])) {
			return null;
		}
		const row = await this.repo.findOne({
			where: { token_hash: hash(secret), kind },
		});
		if (!row || row.client_id !== clientId) return null;
		if (row.used_at) {
			await this.revokeClient(row.connection_id, row.client_id);
			return null;
		}
		if (row.expires_at.getTime() <= Date.now()) return null;
		if (!accept(row)) return null;

		const claimed = await this.repo.update(
			{ id: row.id, used_at: IsNull() },
			{ used_at: new Date() },
		);
		return claimed.affected === 1 ? row : null;
	}

	/** Cuts off one app for one account: its grants and every access token it holds. */
	async revokeClient(connectionId: number, clientId: string): Promise<void> {
		await this.repo.delete({
			connection_id: connectionId,
			client_id: clientId,
		});
		await InjectRepository(McpTokenEntity).delete({
			connection_id: connectionId,
			client_id: clientId,
		});
	}
}

export const oauthGrantService = new OAuthGrantService();
