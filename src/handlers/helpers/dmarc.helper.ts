import { dkimVerify } from "mailauth/lib/dkim/verify";

/**
 * The verified-sender tick for a message opened in the web IMAP client, checked here rather than taken from the
 * message's own headers (a sender can write any Authentication-Results it likes):
 *  - the From domain (or its organisational domain) publishes a DMARC record;
 *  - a DKIM signature this server verifies itself passes for a domain aligned with the From domain: the same
 *    organisational domain, or exactly the same domain when the record asks for it (adkim=s).
 * The record's policy (p=) does not matter. SPF cannot be checked again here (it needs the connecting IP, which only
 * the receiving server saw), so a mail authenticated by SPF alone gets no tick from this check; AirSend's own
 * intake verdict, which includes SPF, comes as the $DmarcPass keyword instead.
 */

export interface DmarcAlignmentPolicy {
	adkim?: string;
	aspf?: string;
}

// mailauth's own helpers, the ones apiv2's intake uses (InboundSenderPolicy), so both judge alike.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const getDmarcRecord = require("mailauth/lib/dmarc/get-dmarc-record") as (
	domain: string,
) => Promise<(DmarcAlignmentPolicy & { v?: string }) | false>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getAlignment } = require("mailauth/lib/tools") as {
	getAlignment: (
		fromDomain: string,
		domains: string[],
		strict?: boolean,
	) => { domain: string } | false;
};

/** The largest message checked: DKIM hashes the whole body. */
const MAX_CHECKED_BYTES = 25 * 1024 * 1024;
const RECORD_TTL_MS = 30 * 60 * 1000;
const LOOKUP_TIMEOUT_MS = 4000;

const normalDomain = (domain: string | null | undefined) =>
	String(domain ?? "")
		.trim()
		.toLowerCase()
		.replace(/\.+$/, "");

/**
 * True when one of the passing DKIM domains is aligned with the From domain under the record. Strict mode is checked
 * here: mailauth's strict mode still compares organisational domains.
 */
export function isDkimAligned(
	fromDomain: string,
	record: DmarcAlignmentPolicy | null | false | undefined,
	dkimPassDomains: (string | null | undefined)[],
): boolean {
	const from = normalDomain(fromDomain);
	if (!record || !from) return false;
	const passing = dkimPassDomains.map(normalDomain).filter(Boolean);
	if (passing.length === 0) return false;
	if (
		String(record.adkim ?? "")
			.trim()
			.toLowerCase() === "s"
	) {
		return passing.includes(from);
	}
	return Boolean(getAlignment(from, passing, false));
}

const records = new Map<
	string,
	{ at: number; record: Promise<DmarcAlignmentPolicy | false> }
>();

/** The From domain's DMARC record (or its organisational domain's), cached for a while; false when there is none. */
function dmarcRecordOf(domain: string): Promise<DmarcAlignmentPolicy | false> {
	const cached = records.get(domain);
	if (cached && Date.now() - cached.at < RECORD_TTL_MS) return cached.record;
	const record = Promise.race([
		getDmarcRecord(domain).catch(() => false as const),
		new Promise<false>((resolve) =>
			setTimeout(() => resolve(false), LOOKUP_TIMEOUT_MS),
		),
	]);
	records.set(domain, { at: Date.now(), record });
	if (records.size > 5000) {
		const oldest = records.keys().next().value;
		if (oldest) records.delete(oldest);
	}
	return record;
}

/** The DMARC verdict of a raw RFC 822 message by its DKIM signatures (above). Never throws. */
export async function dmarcPassByDkim(source: Buffer): Promise<boolean> {
	if (!source?.length || source.length > MAX_CHECKED_BYTES) return false;
	try {
		const result = await dkimVerify(source);
		// DMARC needs exactly one From domain.
		const fromDomains = [
			...new Set(
				(result.headerFrom ?? []).map((address) =>
					normalDomain(String(address).split("@").pop()),
				),
			),
		].filter(Boolean);
		if (fromDomains.length !== 1) return false;
		const passing = (result.results ?? [])
			.filter((entry) => entry.status?.result === "pass")
			.map((entry) => entry.signingDomain);
		if (passing.length === 0) return false;
		const fromDomain = fromDomains[0];
		return isDkimAligned(fromDomain, await dmarcRecordOf(fromDomain), passing);
	} catch {
		return false;
	}
}
