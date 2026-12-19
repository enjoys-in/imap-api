import { randomBytes } from "node:crypto";
import { OAuthClientEntity } from "@/factory/entities";
import { InjectRepository } from "@/factory/typeorm";

const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2048;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export class ClientMetadataError extends Error {}

/** https, or http on a loopback address (desktop apps). No fragments, no embedded credentials. */
export function isAcceptableRedirectUri(value: unknown): value is string {
	if (typeof value !== "string" || value.length > MAX_URI_LENGTH) return false;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.hash || url.username || url.password) return false;
	if (url.protocol === "https:") return true;
	return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

export class OAuthClientService {
	private get repo() {
		return InjectRepository(OAuthClientEntity);
	}

	/** RFC 7591 dynamic registration. Only public clients are supported. */
	async register(
		metadata: Record<string, unknown>,
	): Promise<OAuthClientEntity> {
		const uris = metadata.redirect_uris;
		if (
			!Array.isArray(uris) ||
			uris.length === 0 ||
			uris.length > MAX_REDIRECT_URIS ||
			!uris.every(isAcceptableRedirectUri)
		) {
			throw new ClientMetadataError(
				`redirect_uris must list 1-${MAX_REDIRECT_URIS} https URLs (http only for localhost) without fragments`,
			);
		}
		const rawName =
			typeof metadata.client_name === "string" ? metadata.client_name : "";
		const name = rawName.replace(/\s+/g, " ").trim().slice(0, 200);
		return this.repo.save(
			this.repo.create({
				client_id: `mcp_${randomBytes(16).toString("hex")}`,
				client_name: name || "MCP client",
				redirect_uris: [...new Set(uris as string[])],
			}),
		);
	}

	find(clientId: unknown): Promise<OAuthClientEntity | null> {
		if (typeof clientId !== "string" || clientId.length > 64) {
			return Promise.resolve(null);
		}
		return this.repo.findOne({ where: { client_id: clientId } });
	}
}

export const oauthClientService = new OAuthClientService();
