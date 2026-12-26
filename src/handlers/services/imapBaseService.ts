import { createTransport } from "nodemailer";
import { ImapFlow } from "imapflow";
import { ImapFactory } from "../factory/ImapFactory";
import { formatImapError } from "../helpers/error.helper";
import { ImapService } from "./ImapService";
import { mailboxStorageService } from "./MailboxStorageService";

import { ImapUsersEmailConnectionEntity } from "@/factory/entities/imap.entity";
import { InjectRepository } from "@/factory/typeorm";
import type { ImapRequestBody } from "@/utils/interfaces/imap.interface";
import { ListResponse } from "imapflow";

const imapUser = InjectRepository(ImapUsersEmailConnectionEntity);

class ImapBaseService {
	async getUserEmail(useremail: string) {
		return imapUser.findOne({
			where: {
				imap_username: useremail,
				first_time_setup: false,
			},
		});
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

	configDTO(config: any) {
		return {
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
		} catch (error: any) {
			throw new Error(error);
		}
	}

	async setupUser(
		config: Omit<ImapRequestBody, "uses_separate_credentials">,
		skipSMTP: string | undefined = undefined,
		mid?: number | string,
	) {
		let imap_configured = false;
		let smtp_configured = false;
		let data: any[] | null = null;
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
		} catch (error: any) {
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

	async upsertUser(config: Partial<ImapUsersEmailConnectionEntity>) {
		const existingUser = await this.getUserEmail(
			config.imap_username as string,
		);
		if (existingUser) {
			existingUser.imap_host = config.imap_host ?? existingUser.imap_host;
			existingUser.imap_port = config.imap_port ?? existingUser.imap_port;
			existingUser.imap_secure = config.imap_secure ?? existingUser.imap_secure;
			existingUser.imap_username =
				config.imap_username ?? existingUser.imap_username;
			if (config.imap_password) {
				existingUser.imap_password = config.imap_password;
			}
			existingUser.smtp_host = config.smtp_host ?? existingUser.smtp_host;
			existingUser.smtp_port = config.smtp_port ?? existingUser.smtp_port;
			existingUser.smtp_secure = config.smtp_secure ?? existingUser.smtp_secure;
			existingUser.smtp_username =
				config.smtp_username ?? existingUser.smtp_username;
			if (config.smtp_password) {
				existingUser.smtp_password = config.smtp_password;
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
}

export default new ImapBaseService();
