/**
 * A secret from the environment. There are no built-in defaults: a missing (or too short) value stops the
 * process at startup with the variable's name.
 */
function requiredSecret(
	name: string,
	bytes?: { exact?: number; min?: number },
): string {
	const value = process.env[name] ?? "";
	const len = Buffer.byteLength(value, "utf8");
	if (!value)
		throw new Error(
			`${name} must be set in the environment (there is no default)`,
		);
	if (bytes?.exact !== undefined && len !== bytes.exact)
		throw new Error(`${name} must be exactly ${bytes.exact} bytes, got ${len}`);
	if (bytes?.min !== undefined && len < bytes.min)
		throw new Error(`${name} must be at least ${bytes.min} bytes, got ${len}`);
	return value;
}

const APP_ENV = process.env.APP_ENV || "DEV";
const APP_PORT = Number(process.env.APP_PORT) || 7654;
const APP_DOMAIN = process.env.APP_DOMAIN || "localhost";
const __config = {
	APP: {
		APP_PORT,
		APP_ENV,
		API_VERSION: process.env.API_VERSION || "v1",
		APP_DOMAIN,
		APP_URL:
			APP_ENV === "DEV"
				? `http://localhost:${APP_PORT}`
				: `https://imap-api.${APP_DOMAIN}`,
		API_KEY: process.env.API_KEY || "",
		ALLOWED_PRIMARY_DOMAINS: process.env.ALLOWED_PRIMARY_DOMAINS || "",
		MAIL_TEMPLATE_PATH: process.env.MAIL_TEMPLATE_PATH || "",
	},
	SECRETS: {
		SALT: process.env.SALT || "",
		JWT_SECRET_TOKEN: requiredSecret("JWT_SECRET_TOKEN"),
		APP_SECRET: requiredSecret("APP_SECRET"),
		/** AES key for Security (aes-256-cbc uses 32 bytes). */
		ENCRYPTION_KEY: requiredSecret("ENCRYPTION_KEY", { exact: 32 }),
		COOKIE_SECRET: process.env.COOKIE_SECRET || "",
		SESSION_SECRET: process.env.SESSION_SECRET || "",
	},
	DATABASE: {
		DB_DIALECT: process.env.DB_DIALECT || "postgres",
		DATABASE_URL: process.env.DATABASE_URL || "",
		DB_NAME: process.env.DB_NAME || "",
		DB_HOST: process.env.DB_HOST || "",
		DB_USER: process.env.DB_USER || "",
		DB_PASS: process.env.DB_PASS || "",
		DB_PORT: Number(process.env.DB_PORT) || 5432,
	},
	CALENDAR: {
		API_URL: (process.env.CALENDAR_API_URL || "").replace(/\/+$/, ""),
	},
	SMTP_SETTINGS: {
		SMTP_HOST: process.env.SMTP_HOST || "",
		SMTP_TYPE: process.env.SMTP_TYPE || "SSL",
		SMTP_HOST_PORT: Number(process.env.SMTP_HOST_PORT) || 465,
		SMTP_HOST_USER: process.env.SMTP_HOST_USER || "",
		SMTP_HOST_PASS: process.env.SMTP_HOST_PASS || "",
		SMTP_SENDER_NAME: process.env.SMTP_SENDER_NAME || "",
	},
	/** Web push keypair: `npx web-push generate-vapid-keys`. Unset = web push is off. */
	VAPID: {
		PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY || "",
		PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY || "",
		SUBJECT: process.env.VAPID_SUBJECT || "",
	},
	/** Sign-in with Google / Microsoft for mailboxes that only allow XOAUTH2. Unset client ids = provider off. */
	MAIL_OAUTH: {
		GOOGLE_CLIENT_ID: process.env.GOOGLE_OAUTH_CLIENT_ID || "",
		GOOGLE_CLIENT_SECRET: process.env.GOOGLE_OAUTH_CLIENT_SECRET || "",
		MS_CLIENT_ID: process.env.MS_OAUTH_CLIENT_ID || "",
		MS_CLIENT_SECRET: process.env.MS_OAUTH_CLIENT_SECRET || "",
		MS_TENANT: process.env.MS_OAUTH_TENANT || "common",
		/** Public origin the provider redirects back to; defaults to MCP_PUBLIC_URL / APP_URL. */
		CALLBACK_BASE: (process.env.MAIL_OAUTH_CALLBACK_BASE || "").replace(
			/\/+$/,
			"",
		),
		/** Where the browser lands after sign-in when the start request names no redirect. */
		DEFAULT_REDIRECT: process.env.MAIL_OAUTH_DEFAULT_REDIRECT || "",
		/** Extra origins a start request's ?redirect= may point at (comma separated). */
		ALLOWED_REDIRECTS: (process.env.MAIL_OAUTH_ALLOWED_REDIRECTS || "")
			.split(",")
			.map((entry) => entry.trim())
			.filter(Boolean),
	},
	CACHE: {
		CACHE_ENGINE: (process.env.CACHE_ENGINE || "memory").toLowerCase(),
		CACHE_HOST: process.env.CACHE_HOST || "",
		CACHE_PORT: Number(process.env.CACHE_PORT) || 6379,
		ROCKSDB_PATH: process.env.ROCKSDB_PATH || "./data/rocksdb",
	},
};
export const ConfigService = {
	/**
	 * A function that retrieves a value from the config based on the provided key.
	 *
	 * @param {keyof typeof __config} key - the key of the config to retrieve the value from
	 * @return {typeof __config[key]} the value associated with the key in the config
	 */
	get: (key: keyof typeof __config) => {
		const value = __config[key];
		if (!value) {
			throw new Error(`Missing config: ${key}`);
		}
		return value as (typeof __config)[typeof key];
	},
};

export const __CONFIG__ = Object.freeze(__config);
