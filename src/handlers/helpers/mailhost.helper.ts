import { promises as dns } from "node:dns";
import { isIP } from "node:net";
import { isPrivateAddress } from "./autodiscover.helper";

/**
 * Account setup connects to whatever IMAP/SMTP host and port the caller
 * names, so without a policy it can be used to probe internal networks.
 *
 * MAIL_HOST_POLICY:
 *  - "public" (default): every address of the host must be public.
 *  - "private": private networks and loopback are allowed (self-hosted mail
 *    on the same network), but link-local and cloud metadata never are.
 *  - "any": no address check.
 * MAIL_ALLOWED_PORTS: comma-separated ports, default the standard mail ports.
 */
const DEFAULT_PORTS = [25, 143, 465, 587, 993, 2525];

type HostPolicy = "public" | "private" | "any";

function hostPolicy(): HostPolicy {
	const value = String(process.env.MAIL_HOST_POLICY ?? "public").toLowerCase();
	return value === "private" || value === "any" ? value : "public";
}

function allowedPorts(): Set<number> {
	const raw = process.env.MAIL_ALLOWED_PORTS;
	const ports = raw
		? raw
				.split(",")
				.map((port) => Number(port.trim()))
				.filter((port) => Number.isInteger(port) && port > 0 && port < 65536)
		: DEFAULT_PORTS;
	return new Set(ports.length > 0 ? ports : DEFAULT_PORTS);
}

/** Link-local, unspecified and metadata addresses: never a mail server. */
function isLinkLocalOrMetadata(ip: string): boolean {
	const lower = ip.toLowerCase();
	return (
		lower.startsWith("169.254.") ||
		lower === "0.0.0.0" ||
		lower === "::" ||
		lower === "100.100.100.200" ||
		/^fe[89ab][0-9a-f]:/.test(lower) ||
		lower.startsWith("::ffff:169.254.")
	);
}

const MAIL_HOSTNAME =
	/^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** Throws unless `host`:`port` may be used as a mail server under the policy. */
export async function assertMailServerAllowed(
	label: "IMAP" | "SMTP",
	host: unknown,
	port: unknown,
): Promise<void> {
	const name = String(host ?? "").trim();
	const portNumber = Number(port);
	const policy = hostPolicy();

	if (!name || (!isIP(name) && !MAIL_HOSTNAME.test(name))) {
		throw new Error(`${label} host "${name}" is not a valid host name`);
	}
	if (policy !== "any" && !allowedPorts().has(portNumber)) {
		throw new Error(
			`${label} port ${port} is not allowed. Use a standard mail port (${[...allowedPorts()].join(", ")}).`,
		);
	}
	if (policy === "any") {
		return;
	}

	let addresses: string[];
	try {
		addresses = isIP(name)
			? [name]
			: (await dns.lookup(name, { all: true, verbatim: true })).map(
					(entry) => entry.address,
				);
	} catch {
		throw new Error(`${label} host "${name}" could not be resolved`);
	}
	if (addresses.length === 0) {
		throw new Error(`${label} host "${name}" could not be resolved`);
	}

	const refused = addresses.find((address) =>
		policy === "public" ? isPrivateAddress(address) : isLinkLocalOrMetadata(address),
	);
	if (refused) {
		throw new Error(
			`${label} host "${name}" points to a private or reserved address, which this server does not connect to`,
		);
	}
}

/** Check both servers of an account setup request. */
export async function assertMailServersAllowed(config: {
	imap_host?: unknown;
	imap_port?: unknown;
	smtp_host?: unknown;
	smtp_port?: unknown;
}): Promise<void> {
	await assertMailServerAllowed("IMAP", config.imap_host, config.imap_port);
	if (config.smtp_host) {
		await assertMailServerAllowed("SMTP", config.smtp_host, config.smtp_port);
	}
}
