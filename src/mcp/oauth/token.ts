import { createHash, timingSafeEqual } from "node:crypto";
import type { OAuthClientEntity } from "@/factory/entities";
import { mcpTokenService } from "@/handlers/services/McpTokenService";
import imapBaseService from "@/handlers/services/imapBaseService";
import type { Request, Response } from "express";
import { ClientMetadataError, oauthClientService } from "./clients";
import { OAUTH } from "./config";
import { oauthGrantService } from "./grants";

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

const text = (value: unknown): string =>
	typeof value === "string" ? value : "";

function fail(
	res: Response,
	status: number,
	error: string,
	description: string,
): void {
	res.status(status).json({ error, error_description: description });
}

function challengeMatches(verifier: string, challenge: string): boolean {
	const expected = Buffer.from(
		createHash("sha256").update(verifier).digest("base64url"),
	);
	const actual = Buffer.from(challenge);
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function issueTokens(
	res: Response,
	client: OAuthClientEntity,
	connectionId: number,
): Promise<void> {
	const accessToken = await mcpTokenService.issueForClient(
		connectionId,
		client,
		OAUTH.accessTtlSeconds,
	);
	const refreshToken = await oauthGrantService.issue(
		"refresh",
		{ clientId: client.client_id, connectionId, scope: OAUTH.scope },
		OAUTH.refreshTtlMs,
	);
	res.json({
		access_token: accessToken,
		token_type: "Bearer",
		expires_in: OAUTH.accessTtlSeconds,
		refresh_token: refreshToken,
		scope: OAUTH.scope,
	});
}

/** RFC 6749 token endpoint for public clients: authorization_code (with PKCE) and refresh_token. */
export async function token(req: Request, res: Response): Promise<void> {
	res.setHeader("Cache-Control", "no-store");
	res.setHeader("Pragma", "no-cache");
	try {
		const body = (req.body ?? {}) as Record<string, unknown>;
		const client = await oauthClientService.find(body.client_id);
		if (!client) {
			return fail(res, 401, "invalid_client", "Unknown client_id.");
		}

		const grantType = text(body.grant_type);
		if (grantType === "authorization_code") {
			const verifier = text(body.code_verifier);
			if (!VERIFIER.test(verifier)) {
				return fail(
					res,
					400,
					"invalid_request",
					"A valid code_verifier is required.",
				);
			}
			const sentRedirect = text(body.redirect_uri);
			const grant = await oauthGrantService.redeem(
				"code",
				body.code,
				client.client_id,
				(row) =>
					// RFC 6749 §4.1.3: redirect_uri is required here only if it was
					// sent in the authorization request; if sent anyway it must match.
					(row.redirect_uri_explicit === false && !sentRedirect
						? true
						: row.redirect_uri === sentRedirect) &&
					Boolean(row.code_challenge) &&
					challengeMatches(verifier, row.code_challenge as string),
			);
			if (!grant) {
				return fail(
					res,
					400,
					"invalid_grant",
					"The code is invalid, expired or already used.",
				);
			}
			if (!(await imapBaseService.getUserById(grant.connection_id))) {
				return fail(res, 400, "invalid_grant", "The account no longer exists.");
			}
			return issueTokens(res, client, grant.connection_id);
		}

		if (grantType === "refresh_token") {
			const grant = await oauthGrantService.redeem(
				"refresh",
				body.refresh_token,
				client.client_id,
			);
			if (!grant) {
				return fail(
					res,
					400,
					"invalid_grant",
					"The refresh token is invalid, expired or already used.",
				);
			}
			if (!(await imapBaseService.getUserById(grant.connection_id))) {
				return fail(res, 400, "invalid_grant", "The account no longer exists.");
			}
			return issueTokens(res, client, grant.connection_id);
		}

		return fail(
			res,
			400,
			"unsupported_grant_type",
			"Use authorization_code or refresh_token.",
		);
	} catch {
		return fail(res, 500, "server_error", "Could not complete the request.");
	}
}

/** RFC 7591 dynamic client registration. Open by design; the router rate limits it. */
export async function register(req: Request, res: Response): Promise<void> {
	try {
		const client = await oauthClientService.register(
			(req.body ?? {}) as Record<string, unknown>,
		);
		res.status(201).json({
			client_id: client.client_id,
			client_id_issued_at: Math.floor(client.created_at.getTime() / 1000),
			client_name: client.client_name,
			redirect_uris: client.redirect_uris,
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			scope: OAUTH.scope,
		});
	} catch (error) {
		if (error instanceof ClientMetadataError) {
			return fail(res, 400, "invalid_redirect_uri", error.message);
		}
		return fail(res, 500, "server_error", "Could not register the client.");
	}
}
