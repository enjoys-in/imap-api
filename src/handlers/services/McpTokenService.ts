import { createHash, randomBytes } from "node:crypto";
import { McpTokenEntity, OAuthGrantEntity } from "@/factory/entities";
import { InjectRepository } from "@/factory/typeorm";
import type { Request, Response } from "express";
import { IsNull, LessThan } from "typeorm";
import { requireIdentity } from "../helpers/mailbox.helper";
import { sendError, sendSuccess } from "../helpers/response.helper";

/** Recognisable prefix, so leaked tokens are easy to spot in logs and secret scanners. */
export const MCP_TOKEN_PREFIX = "asm_";

const MAX_TOKENS_PER_ACCOUNT = 20;
const DEFAULT_EXPIRY_DAYS = 90;
const MAX_EXPIRY_DAYS = 365;
const LAST_USED_REFRESH_MS = 60_000;
const DAY_MS = 86_400_000;

const hashToken = (token: string): string =>
	createHash("sha256").update(token).digest("hex");

const describe = (row: McpTokenEntity) => ({
	id: row.id,
	name: row.name,
	prefix: row.token_prefix,
	viaOAuth: row.client_id !== null,
	expiresAt: row.expires_at,
	lastUsedAt: row.last_used_at,
	createdAt: row.created_at,
});

export class McpTokenService {
	private get repo() {
		return InjectRepository(McpTokenEntity);
	}

	/** Returns the saved row and the plain token, which is never stored and cannot be shown again. */
	async create(
		connectionId: number,
		name: string,
		expiresInDays: number,
	): Promise<{ row: McpTokenEntity; token: string }> {
		const existing = await this.repo.count({
			where: { connection_id: connectionId, client_id: IsNull() },
		});
		if (existing >= MAX_TOKENS_PER_ACCOUNT) {
			throw new Error(
				`Token limit reached (${MAX_TOKENS_PER_ACCOUNT}). Revoke one you no longer use.`,
			);
		}
		const token = `${MCP_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
		const row = await this.repo.save(
			this.repo.create({
				connection_id: connectionId,
				name,
				token_hash: hashToken(token),
				token_prefix: token.slice(0, MCP_TOKEN_PREFIX.length + 4),
				client_id: null,
				expires_at: new Date(Date.now() + expiresInDays * DAY_MS),
				last_used_at: null,
			}),
		);
		return { row, token };
	}

	/**
	 * Short-lived access token for an OAuth app. Not counted against the personal
	 * token limit; the app's older expired tokens are cleared as it asks for new ones.
	 */
	async issueForClient(
		connectionId: number,
		client: { client_id: string; client_name: string },
		ttlSeconds: number,
	): Promise<string> {
		await this.repo.delete({
			connection_id: connectionId,
			client_id: client.client_id,
			expires_at: LessThan(new Date()),
		});
		const token = `${MCP_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
		await this.repo.save(
			this.repo.create({
				connection_id: connectionId,
				name: `${client.client_name.slice(0, 80)} (OAuth)`,
				token_hash: hashToken(token),
				token_prefix: token.slice(0, MCP_TOKEN_PREFIX.length + 4),
				client_id: client.client_id,
				expires_at: new Date(Date.now() + ttlSeconds * 1000),
				last_used_at: null,
			}),
		);
		return token;
	}

	/** Resolves a presented token to its row, or null when unknown or expired. */
	async authenticate(token: string): Promise<McpTokenEntity | null> {
		if (!token.startsWith(MCP_TOKEN_PREFIX)) return null;
		const row = await this.repo.findOne({
			where: { token_hash: hashToken(token) },
		});
		if (!row) return null;
		if (row.expires_at && row.expires_at.getTime() <= Date.now()) return null;

		const lastUsed = row.last_used_at?.getTime() ?? 0;
		if (Date.now() - lastUsed > LAST_USED_REFRESH_MS) {
			void this.repo
				.update({ id: row.id }, { last_used_at: new Date() })
				.catch(() => undefined);
		}
		return row;
	}

	list(connectionId: number): Promise<McpTokenEntity[]> {
		return this.repo.find({
			where: { connection_id: connectionId },
			order: { id: "DESC" },
		});
	}

	/** Revoking an app's token also ends the app's refresh tokens, so it cannot sign itself back in. */
	async revoke(connectionId: number, id: number): Promise<boolean> {
		const row = await this.repo.findOne({
			where: { id, connection_id: connectionId },
		});
		if (!row) return false;
		if (row.client_id) {
			await InjectRepository(OAuthGrantEntity).delete({
				connection_id: connectionId,
				client_id: row.client_id,
			});
			await this.repo.delete({
				connection_id: connectionId,
				client_id: row.client_id,
			});
		} else {
			await this.repo.delete({ id, connection_id: connectionId });
		}
		return true;
	}
}

export const mcpTokenService = new McpTokenService();

/** HTTP handlers for managing tokens. They need the normal JWT login, so a token cannot mint more tokens. */
export class McpTokenApiService {
	async create(req: Request, res: Response) {
		try {
			const { connectionId } = requireIdentity(req);
			const name = String(req.body?.name ?? "").trim();
			if (!name || name.length > 100) {
				throw new Error("name is required (1-100 characters)");
			}
			const days = req.body?.expiresInDays ?? DEFAULT_EXPIRY_DAYS;
			if (!Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) {
				throw new Error(
					`expiresInDays must be a whole number from 1 to ${MAX_EXPIRY_DAYS}`,
				);
			}
			const { row, token } = await mcpTokenService.create(
				connectionId,
				name,
				days,
			);
			return sendSuccess(
				res,
				{ ...describe(row), token },
				"Copy the token now. It is shown only once.",
				201,
			);
		} catch (error) {
			return sendError(res, error);
		}
	}

	async list(req: Request, res: Response) {
		try {
			const { connectionId } = requireIdentity(req);
			const rows = await mcpTokenService.list(connectionId);
			return sendSuccess(res, rows.map(describe));
		} catch (error) {
			return sendError(res, error);
		}
	}

	async revoke(req: Request, res: Response) {
		try {
			const { connectionId } = requireIdentity(req);
			const id = Number(req.params?.id);
			if (!Number.isInteger(id) || id <= 0) {
				throw new Error("A numeric token id is required");
			}
			if (!(await mcpTokenService.revoke(connectionId, id))) {
				throw new Error("Token not found");
			}
			return sendSuccess(res, { id }, "Token revoked");
		} catch (error) {
			return sendError(res, error);
		}
	}
}

export const mcpTokenApiService = new McpTokenApiService();
