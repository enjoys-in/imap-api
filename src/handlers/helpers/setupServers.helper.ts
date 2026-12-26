import type { ImapRequestBody } from "@/utils/interfaces/imap.interface";
import imapBaseService from "../services/imapBaseService";
import { assertMailServerAllowed } from "./mailhost.helper";

interface SetupServerOptions {
	skipSmtp: boolean;
	smtpProvided: boolean;
}

interface SetupServers {
	config: ImapRequestBody;
	keepStoredSmtp: boolean;
}

export async function resolveSetupServers(
	requested: ImapRequestBody,
	{ skipSmtp, smtpProvided }: SetupServerOptions,
): Promise<SetupServers> {
	await assertMailServerAllowed(
		"IMAP",
		requested.imap_host,
		requested.imap_port,
	);
	if (!skipSmtp) {
		await assertMailServerAllowed(
			"SMTP",
			requested.smtp_host,
			requested.smtp_port,
		);
		return { config: requested, keepStoredSmtp: false };
	}
	if (smtpProvided) {
		try {
			await assertMailServerAllowed(
				"SMTP",
				requested.smtp_host,
				requested.smtp_port,
			);
			return { config: requested, keepStoredSmtp: false };
		} catch {}
	}
	return {
		config: imapBaseService.withSmtpDefaults({
			...requested,
			smtp_host: "",
			smtp_port: 0,
			smtp_secure: false,
			smtp_username: "",
			smtp_password: "",
		}),
		keepStoredSmtp: true,
	};
}
