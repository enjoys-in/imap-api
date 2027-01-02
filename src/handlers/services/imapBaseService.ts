import { ImapFlow } from "imapflow";
import { createTransport } from "nodemailer";
import { ImapFactory } from "../factory/ImapFactory";
import { formatImapError } from "../helpers/error.helper";
import { ImapService, type SyncedFolder } from "./ImapService";
import { mailboxStorageService } from "./MailboxStorageService";

import { __CONFIG__ } from "@/app/config";
import { ImapUsersEmailConnectionEntity } from "@/factory/entities/imap.entity";
import { InjectRepository } from "@/factory/typeorm";
import { Logging } from "@/logs";
import type { MailOAuthProviderConfig } from "@/mail-oauth/providers";
import { getFreshAccessToken } from "@/mail-oauth/tokens";
import {
	decryptSecret,
	encryptSecret,
	isEncryptedSecretV2,
	isLegacyEncryptedSecret,
} from "@/utils/helpers/security";
import type { ImapRequestBody } from "@/utils/interfaces/imap.interface";

/** The stored connection fields configDTO turns into an IMAP/SMTP config. */
type ConnectionConfigSource = Pick<
	ImapUsersEmailConnectionEntity,
	| "imap_host"
	| "imap_port"
	| "imap_secure"
	| "imap_username"
	| "imap_password"
	| "smtp_host"
	| "smtp_port"
	| "smtp_secure"
	| "smtp_username"
	| "smtp_password"
> &
	Partial<Pick<ImapUsersEmailConnectionEntity, "id" | "auth_type">>;
import { AppEvents } from "@/utils/services/Events";
import { Raw } from "typeorm";

const imapUser = InjectRepository(ImapUsersEmailConnectionEntity);

/** Case-insensitive match on the login name (parameterized). */
const loginIs = (login: string) =>
	Raw((alias) => `LOWER(${alias}) = LOWER(:login)`, { login });

const SECRET_COLUMNS = [
	"imap_password",
	"smtp_password",
	"oauth_refresh_token",
	"oauth_access_token",
] as const;

class ImapBaseService {
	/** The set-up account for a login name, matched case-insensitively. */
	async getUserEmail(useremail: string) {
		if (!useremail) return null;
		return imapUser.findOne({
			where: {
				imap_username: loginIs(useremail),
				first_time_setup: false,
			},
		});
	}

	/** Any row for a login name, set up or not (logins are unique). */
	async findAccountByLogin(login: string) {
		if (!login) return null;
		return imapUser.findOne({ where: { imap_username: loginIs(login) } });
	}

	/** True for accounts that sign in with Google/Microsoft instead of a password. */
	isOAuthAccount(
		account:
			| Pick<ImapUsersEmailConnectionEntity, "auth_type">
			| null
			| undefined,
	): boolean {
		return account?.auth_type === "oauth2";
	}

	async getUserById(mid: number | string) {
		return imapUser.findOne({
			where: {
				id: Number(mid),
				first_time_setup: false,
			},
		});
	}

	/**
	 * Check a password against the IMAP server itself with a throwaway
	 * connection, so a cached session can never vouch for it.
	 */
	async verifyImapPassword(
		config: Pick<
			ImapRequestBody,
			"imap_host" | "imap_port" | "imap_secure" | "imap_username"
		>,
		password: string,
	): Promise<boolean> {
		const probe = new ImapFlow({
			host: config.imap_host,
			port: Number(config.imap_port),
			secure: Boolean(config.imap_secure),
			auth: { user: config.imap_username, pass: password },
			logger: false,
			tls: { servername: config.imap_host },
			connectionTimeout: 15_000,
			greetingTimeout: 10_000,
		});
		probe.on("error", () => {});
		try {
			await probe.connect();
			return true;
		} catch {
			return false;
		} finally {
			try {
				await probe.logout();
			} catch {
				probe.close();
			}
		}
	}

	configDTO(config: ConnectionConfigSource) {
		const oauth = config?.auth_type === "oauth2" && config?.id;
		return {
			...(oauth
				? {
						auth_type: "oauth2" as const,
						getAccessToken: () => getFreshAccessToken(Number(config.id)),
					}
				: { auth_type: "password" as const }),
			imap_host: config.imap_host,
			imap_port: config.imap_port,
			imap_secure: config.imap_secure,
			imap_username: config.imap_username,
			imap_password: config.imap_password,
			smtp_host: config.smtp_host,
			smtp_port: config.smtp_port,
			smtp_secure: config.smtp_secure,
			smtp_username: config.smtp_username,
			smtp_password: config.smtp_password,
		};
	}

	/**
	 * The email_connections SMTP columns are NOT NULL, but clients may omit the
	 * SMTP block (e.g. skipSMTP=1). Fill the gaps from the IMAP settings so the
	 * account can still be provisioned.
	 */
	withSmtpDefaults<T extends Partial<ImapRequestBody>>(config: T): T {
		const smtp_secure = config.smtp_secure ?? false;
		return {
			...config,
			smtp_host: config.smtp_host || config.imap_host,
			smtp_port: Number(config.smtp_port) || (smtp_secure ? 465 : 587),
			smtp_secure,
			smtp_username: config.smtp_username || config.imap_username,
			smtp_password: config.smtp_password || config.imap_password,
		};
	}

	async loginUser(config: ImapRequestBody, mid?: number | string) {
		try {
			const imap = ImapFactory.getOrCreate(config.imap_username, config, mid);

			if (!imap.isConnected()) {
				await imap.authenticate();
			}
			const data = await imap.syncFolders();

			if (mid && data) {
				await mailboxStorageService.saveMailboxes(Number(mid), data);
			}

			return data;
		} catch (error) {
			throw new Error(String(error));
		}
	}

	async setupUser(
		config: Omit<ImapRequestBody, "uses_separate_credentials">,
		skipSMTP: string | undefined = undefined,
		mid?: number | string,
	) {
		let imap_configured = false;
		let smtp_configured = false;
		let data: SyncedFolder[] | null = null;
		try {
			const imap = ImapFactory.getOrCreate(config.imap_username, config, mid);

			if (!imap.isConnected()) {
				await imap.authenticate();
			}
			data = await imap.syncFolders();

			if (mid && data) {
				await mailboxStorageService.saveMailboxes(Number(mid), data);
			}

			imap_configured = true;

			if (!skipSMTP || skipSMTP !== "1") {
				const transport = createTransport({
					host: config.smtp_host,
					port: config.smtp_port,
					secure: config.smtp_secure,
					auth: {
						user: config.smtp_username,
						pass: config.smtp_password,
					},
				});
				smtp_configured = Boolean(await transport.verify());
			}

			return {
				imap_configured,
				smtp_configured,
				data,
			};
		} catch (error) {
			const stage = imap_configured
				? "SMTP verification failed"
				: "IMAP setup failed";
			throw new Error(`${stage}: ${formatImapError(error)}`);
		}
	}
	async insertIntoDb(config: Partial<ImapUsersEmailConnectionEntity>) {
		const instance = imapUser.create({
			...config,
			first_time_setup: false,
			last_synced_at: new Date(),
		});
		return imapUser.save(instance);
	}

	async upsertUser(
		config: Partial<ImapUsersEmailConnectionEntity>,
		{ keepStoredSmtp = false }: { keepStoredSmtp?: boolean } = {},
	) {
		// Logins are unique (case-insensitively): update whatever row holds it,
		// including one left half set up, instead of inserting a duplicate.
		const existingUser = await this.findAccountByLogin(
			config.imap_username as string,
		);
		if (existingUser) {
			const sharedPassword =
				existingUser.smtp_password === existingUser.imap_password;
			existingUser.imap_host = config.imap_host ?? existingUser.imap_host;
			existingUser.imap_port = config.imap_port ?? existingUser.imap_port;
			existingUser.imap_secure = config.imap_secure ?? existingUser.imap_secure;
			// Keep the stored spelling of the login; it matches case-insensitively.
			if (config.imap_password) {
				existingUser.imap_password = config.imap_password;
				// A working password (setup just authenticated with it) switches
				// the account back to password sign-in.
				if (!config.auth_type && existingUser.auth_type === "oauth2") {
					existingUser.auth_type = "password";
					existingUser.oauth_provider = null;
					existingUser.oauth_access_token = null;
					existingUser.oauth_refresh_token = null;
					existingUser.oauth_expires_at = null;
				}
			}
			if (config.auth_type) {
				existingUser.auth_type = config.auth_type;
			}
			if (!keepStoredSmtp || !existingUser.smtp_host) {
				existingUser.smtp_host = config.smtp_host ?? existingUser.smtp_host;
				existingUser.smtp_port = config.smtp_port ?? existingUser.smtp_port;
				existingUser.smtp_secure =
					config.smtp_secure ?? existingUser.smtp_secure;
				existingUser.smtp_username =
					config.smtp_username ?? existingUser.smtp_username;
				if (config.smtp_password) {
					existingUser.smtp_password = config.smtp_password;
				}
			} else if (sharedPassword && config.imap_password) {
				existingUser.smtp_password = config.imap_password;
			}
			if (config.display_name) {
				existingUser.display_name = config.display_name;
			}
			existingUser.imap_configured = config.imap_configured ?? true;
			existingUser.smtp_configured = config.smtp_configured ?? true;
			existingUser.first_time_setup = false;
			existingUser.last_synced_at = new Date();
			return imapUser.save(existingUser);
		}

		return this.insertIntoDb(config);
	}

	/**
	 * Create or update an account that signs in with Google/Microsoft. Tokens
	 * arrive already encrypted (tokenColumns); passwords are cleared.
	 */
	async saveOAuthAccount(input: {
		existing: ImapUsersEmailConnectionEntity | null;
		email: string;
		displayName?: string;
		provider: MailOAuthProviderConfig;
		tokens: {
			oauth_access_token: string;
			oauth_expires_at: Date;
			oauth_refresh_token?: string;
		};
	}): Promise<ImapUsersEmailConnectionEntity> {
		const { existing, email, displayName, provider, tokens } = input;
		const columns: Partial<ImapUsersEmailConnectionEntity> = {
			imap_host: provider.imap.host,
			imap_port: provider.imap.port,
			imap_secure: provider.imap.secure,
			smtp_host: provider.smtp.host,
			smtp_port: provider.smtp.port,
			smtp_secure: provider.smtp.secure,
			smtp_username: existing?.imap_username ?? email,
			imap_password: "",
			smtp_password: "",
			auth_type: "oauth2",
			oauth_provider: provider.id,
			oauth_access_token: tokens.oauth_access_token,
			oauth_expires_at: tokens.oauth_expires_at,
			...(tokens.oauth_refresh_token
				? { oauth_refresh_token: tokens.oauth_refresh_token }
				: {}),
			uses_same_credentials: true,
			imap_configured: true,
			smtp_configured: true,
			first_time_setup: false,
			last_synced_at: new Date(),
			sync_error: null as unknown as string,
		};
		if (existing) {
			if (displayName && !existing.display_name) {
				columns.display_name = displayName;
			}
			await imapUser.update(existing.id, columns);
		} else {
			await imapUser.insert({
				...columns,
				imap_username: email,
				display_name: displayName ?? email.split("@")[0],
			});
		}
		// Sessions built with the old settings must reconnect with the token.
		ImapFactory.removeInstance(existing?.id ?? email);
		const saved = await this.findAccountByLogin(email);
		if (!saved) {
			throw new Error("The account could not be saved");
		}
		return saved;
	}

	/**
	 * Re-encrypt secrets still in the legacy CryptoJS format with AES-256-GCM.
	 * Safe to run repeatedly and from several processes at once: each row is
	 * only rewritten while its stored ciphertext is still the one read.
	 */
	async reencryptLegacySecrets(): Promise<number> {
		// Anything stored that is not yet v2: legacy ciphertext or plain text.
		const legacyCondition = SECRET_COLUMNS.map(
			(column) =>
				`(c.${column} IS NOT NULL AND c.${column} <> '' AND c.${column} NOT LIKE 'enc:v2:%')`,
		).join(" OR ");
		const rows: Record<string, unknown>[] = await imapUser
			.createQueryBuilder("c")
			.select([
				"c.id AS id",
				...SECRET_COLUMNS.map((column) => `c.${column} AS ${column}`),
			])
			.where(legacyCondition)
			.getRawMany();

		let migrated = 0;
		for (const row of rows) {
			const changes: Record<string, string> = {};
			const guard: string[] = ["id = :id"];
			const params: Record<string, unknown> = { id: row.id };
			for (const column of SECRET_COLUMNS) {
				const stored = row[column];
				if (typeof stored === "string" && isLegacyEncryptedSecret(stored)) {
					const plain = decryptSecret(stored, __CONFIG__.SECRETS.APP_SECRET);
					// A value that would not decrypt is left for a person to fix.
					if (plain && plain !== stored) {
						changes[column] = encryptSecret(plain);
						guard.push(`${column} = :old_${column}`);
						params[`old_${column}`] = stored;
					}
				} else if (
					typeof stored === "string" &&
					stored &&
					!isEncryptedSecretV2(stored)
				) {
					// Plain text left by older code: encrypt it too.
					changes[column] = encryptSecret(stored);
					guard.push(`${column} = :old_${column}`);
					params[`old_${column}`] = stored;
				}
			}
			if (Object.keys(changes).length === 0) continue;
			const result = await imapUser
				.createQueryBuilder()
				.update()
				.set(changes)
				.where(guard.join(" AND "), params)
				.callListeners(false)
				.updateEntity(false)
				.execute();
			migrated += result.affected ?? 0;
		}
		return migrated;
	}
}

const imapBaseService = new ImapBaseService();

AppEvents.on("start", () => {
	void imapBaseService
		.reencryptLegacySecrets()
		.then((count) => {
			if (count > 0) {
				Logging.dev(
					`Re-encrypted stored secrets of ${count} account(s) with AES-256-GCM`,
				);
			}
		})
		.catch((error) => {
			Logging.dev(
				`Re-encrypting stored secrets failed: ${error?.message ?? error}`,
			);
		});
});

export default imapBaseService;
