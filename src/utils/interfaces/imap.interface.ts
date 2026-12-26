export interface ImapConfig {
	imap_host: string;
	imap_port: number;
	imap_secure: boolean;
	imap_username: string;
	/** Empty for "oauth2" accounts. */
	imap_password: string;
	/** "oauth2" authenticates with XOAUTH2 access tokens. Default "password". */
	auth_type?: "password" | "oauth2";
	/** For "oauth2": a current access token, refreshed when near expiry. Called on every connect. */
	getAccessToken?: () => Promise<string>;
}
export interface SmtpConfig {
	smtp_host: string;
	smtp_port: number;
	smtp_secure: boolean;
}
export interface SharedCredentials {
	uses_same_credentials: true;
	smtp_username?: string; // Will reuse IMAP creds if not provided
	smtp_password?: string;
}

export interface SeparateCredentials {
	uses_same_credentials: false;
	smtp_username: string;
	smtp_password: string;
}
export type ImapRequestBody = ImapConfig &
	SmtpConfig &
	(SharedCredentials | SeparateCredentials) & {
		display_name?: string;
	};

export interface AttachmentInfo {
	part: string;
	fileName: string;
	contentType: string;
	size: number;
	contentId: string | null;
	isInline: boolean;
}
