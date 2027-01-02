import { EventEmitter } from "node:events";
import type { Readable } from "node:stream";
import { dmarcPassByDkim } from "@/handlers/helpers/dmarc.helper";
import { markSharedNamespace } from "@/handlers/helpers/folder.helper";
import { Logging } from "@/logs";
import type {
	AttachmentInfo,
	ImapConfig,
} from "@/utils/interfaces/imap.interface";
import {
	type FetchMessageObject,
	type FetchQueryObject,
	ImapFlow,
	type ListResponse,
	type ListTreeResponse,
	type MessageEnvelopeObject,
	type MessageStructureObject,
	type SearchObject,
} from "imapflow";
import { type ParsedMail, simpleParser } from "mailparser";
import {
	CapabilityManager,
	CapabilityNotSupportedError,
	ImapCapability,
} from "./CapabilityManager";
import {
	type AclEntry,
	type FolderRights,
	getAcl,
	myRights,
	rightsOf,
} from "./imapExtensions/acl";
import {
	type CreatableSpecialUse,
	createFolder,
} from "./imapExtensions/createSpecialUse";
import { ESORT_RETURN, parseEsort } from "./imapExtensions/esort";
import {
	type MetadataReadOptions,
	getMetadata,
	setMetadata,
} from "./imapExtensions/metadata";
import { fetchPreviews } from "./imapExtensions/preview";
import {
	type SizedStatus,
	type StatusItem,
	statusWithSize,
} from "./imapExtensions/status";
import {
	type NotifyEvent,
	type UntaggedResponse,
	isStatusForOtherMailbox,
	notifySetAttributes,
	parseNotifyList,
	parseNotifyStatus,
} from "./imapNotify";

// ImapFlow's own path helpers (modified UTF-7, INBOX case, namespace prefix),
// so NOTIFY paths match the paths its LIST and STATUS report. Not typed.
const imapflowTools = require("imapflow/lib/tools.js") as {
	decodePath(connection: ImapFlow, path: string): string;
	normalizePath(connection: ImapFlow, path: string): string;
};

async function streamToBuffer(stream: Readable): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

const MESSAGE_QUERY: FetchQueryObject = {
	envelope: true,
	uid: true,
	flags: true,
	bodyStructure: true,
	size: true,
	internalDate: true,
	// Only the References header: with In-Reply-To from the envelope it lets
	// clients thread a plain listing.
	headers: ["references"],
};

const UID_BATCH = 500;

/** Server events re-emitted by ImapService so listeners survive reconnects. */
const FORWARDED_EVENTS = [
	"exists",
	"expunge",
	"flags",
	"close",
	"error",
] as const;

/** ImapService event carrying a NotifyEvent. */
const NOTIFY_EVENT = "notify";

type UntaggedHandler = (untagged: UntaggedResponse) => Promise<void> | void;

/**
 * The parts of ImapFlow's connection NOTIFY needs that it does not type:
 * exec() for a raw command, and the handler maps for untagged responses that
 * arrive outside any command of ours.
 */
interface FlowInternals {
	exec(
		command: string,
		attributes: unknown[],
		options?: { untagged?: Record<string, UntaggedHandler> },
	): Promise<{ next?: () => void } | undefined>;
	preCheck?: false | (() => Promise<void>);
	untaggedHandlers: Record<string, UntaggedHandler | null | undefined>;
	sectionHandlers: Record<
		string,
		((section: unknown[]) => unknown) | undefined
	>;
	getUntaggedHandler(
		command: string,
		attributes: unknown[],
	): UntaggedHandler | undefined;
	currentRequest?: { command?: string; attributes?: unknown[] } | false;
}

/** A listed folder with the counters syncFolders reads while it is open. */
export type SyncedFolder = ListResponse & {
	id: number;
	total_count: number;
	unseen_count: number;
	uidValidity: number | null;
	uidNext: number | null;
	highestModseq: string | null;
};

export interface FolderStatus {
	box: ListResponse;
	status: {
		messages: number;
		unseen: number;
		uidNext: number;
		uidValidity: number;
		highestModseq: string | null;
		/** Folder size in bytes; only from servers with STATUS=SIZE. */
		size?: number;
	} | null;
}

function collectAttachments(
	structure: MessageStructureObject | undefined,
	found: AttachmentInfo[],
) {
	if (!structure) {
		return;
	}
	const type = (structure.type || "").toLowerCase();
	if (type.startsWith("multipart/")) {
		for (const child of structure.childNodes ?? []) {
			collectAttachments(child, found);
		}
		return;
	}

	const disposition = structure.disposition;
	const part = structure.part ?? "1";
	const fileName =
		structure.dispositionParameters?.filename || structure.parameters?.name;
	const contentId = structure.id ? structure.id.replace(/^<|>$/g, "") : null;
	const isBodyText =
		(type === "text/plain" || type === "text/html") &&
		!fileName &&
		disposition !== "attachment";
	if (isBodyText) {
		return;
	}

	const encodedSize = structure.size ?? 0;
	found.push({
		part,
		fileName: fileName || `attachment-${part}`,
		contentType: type,
		size:
			structure.encoding === "base64"
				? Math.floor((encodedSize * 3) / 4)
				: encodedSize,
		contentId,
		isInline:
			disposition !== "attachment" &&
			(disposition === "inline" ||
				Boolean(contentId) ||
				type === "text/calendar"),
	});
}

export function toEmailSummary(message: FetchMessageObject) {
	const attachments: AttachmentInfo[] = [];
	collectAttachments(message.bodyStructure, attachments);
	return {
		message_id: message.envelope?.messageId,
		// Lets clients group a plain listing into conversations without a /threads call.
		in_reply_to:
			message.envelope?.inReplyTo?.match(MESSAGE_ID_PATTERN)?.[0] ?? null,
		references: parseReferences(message.headers),
		uid: message.uid,
		type: message.bodyStructure?.type,
		size: message.size ?? message.bodyStructure?.size,
		subject: message.envelope?.subject,
		from: message.envelope?.from?.map((f) => f.address).join(", "),
		to: message.envelope?.to?.map((t) => t.address).join(", "),
		date: message.envelope?.date ?? message.internalDate,
		flags: message.flags,
		attachments,
	};
}

export type EmailSummary = ReturnType<typeof toEmailSummary>;
/** A message plus the headers conversation threading needs. */
export type ThreadMessage = EmailSummary & {
	path: string;
	in_reply_to: string | null;
	references: string[];
	/** Server thread id (RFC 8474 THREADID or Gmail X-GM-THRID), when offered. */
	thread_id: string | null;
};

const MESSAGE_ID_PATTERN = /<[^<>\s]+>/g;

/** Message-IDs listed in a References header, oldest first. */
function parseReferences(headers: Buffer | undefined): string[] {
	if (!headers) return [];
	const text = headers.toString("utf8").replace(/\r?\n[ \t]+/g, " ");
	const line = text
		.split(/\r?\n/)
		.find((entry) => /^references\s*:/i.test(entry));
	return line
		? (line.slice(line.indexOf(":") + 1).match(MESSAGE_ID_PATTERN) ?? [])
		: [];
}

function toThreadMessage(
	path: string,
	message: FetchMessageObject,
): ThreadMessage {
	const inReplyTo =
		message.envelope?.inReplyTo?.match(MESSAGE_ID_PATTERN)?.[0] ?? null;
	return {
		...toEmailSummary(message),
		path,
		in_reply_to: inReplyTo,
		references: parseReferences(message.headers),
		thread_id: message.threadId ? String(message.threadId) : null,
	};
}

/** Flatten one parenthesised THREAD response branch into its message numbers. */
function flattenThread(node: unknown, into: number[]): number[] {
	if (Array.isArray(node)) {
		for (const child of node) flattenThread(child, into);
	} else if (node && typeof node === "object") {
		const value = (node as { value?: unknown; attributes?: unknown }).value;
		if (typeof value === "string" && /^\d+$/.test(value)) {
			into.push(Number(value));
		} else if (Array.isArray((node as { attributes?: unknown }).attributes)) {
			flattenThread((node as { attributes: unknown[] }).attributes, into);
		}
	}
	return into;
}

/**
 * Key for a per-folder result map: the folder name, as clients expect, or
 * the full path when another folder already uses that name (Archive/2023
 * vs Projects/2023), so neither overwrites the other.
 */
export function folderResultKey(
	results: Record<string, unknown>,
	box: { name: string; path: string },
): string {
	return box.name in results ? box.path : box.name;
}

export interface MailboxSession {
	info: {
		exists: number;
		uidNext: number;
		uidValidity: number;
		highestModseq: string | null;
	};
	fetch(range: string, byUid: boolean): Promise<EmailSummary[]>;
	flags(uids: number[]): Promise<Map<number, string[]>>;
	search(query: SearchObject): Promise<number[]>;
	/** Sequence number of the message with this UID, or null if it is gone. */
	seqOf(uid: number): Promise<number | null>;
}

export class ImapService {
	private client!: ImapFlow;
	private _capabilities!: CapabilityManager;
	private config: ImapConfig;
	/**
	 * Listeners (SSE streams, watchers) attach here, not to the ImapFlow
	 * client: a reconnect replaces the client, and listeners attached to the
	 * old one would silently stop receiving events.
	 */
	private readonly events = new EventEmitter();
	/**
	 * The client NOTIFY SET last succeeded on. A reconnect makes a new client,
	 * so NOTIFY counts as active only while this is still the current one.
	 */
	private notifyClient: ImapFlow | null = null;
	/** Clients whose untagged handlers are already routed to NOTIFY. */
	private readonly notifyHooked = new WeakSet<ImapFlow>();

	constructor(config: ImapConfig) {
		this.config = config;
		this.events.setMaxListeners(0);
		// An "error" event without a listener would throw; keep a no-op sink.
		this.events.on("error", () => {});
		this.initClient();
	}

	/** True when `config` is the same login on the same server (secret ignored). */
	isSameAccount(config: ImapConfig): boolean {
		return (
			String(this.config.imap_host).toLowerCase() ===
				String(config.imap_host).toLowerCase() &&
			Number(this.config.imap_port) === Number(config.imap_port) &&
			this.config.imap_username === config.imap_username
		);
	}

	/** True when `config` points at the same account with the same secret. */
	matches(config: ImapConfig): boolean {
		const authType = config.auth_type ?? "password";
		return (
			this.config.imap_host === config.imap_host &&
			Number(this.config.imap_port) === Number(config.imap_port) &&
			Boolean(this.config.imap_secure) === Boolean(config.imap_secure) &&
			this.config.imap_username === config.imap_username &&
			(this.config.auth_type ?? "password") === authType &&
			// OAuth tokens are fetched per connect, so only passwords are compared.
			(authType === "oauth2" ||
				this.config.imap_password === config.imap_password)
		);
	}

	/**
	 * Adopt new connection settings (password or host changed). The current
	 * socket is closed so the next authenticate() reconnects with them;
	 * registered listeners are kept.
	 */
	updateConfig(config: ImapConfig): void {
		if (this.matches(config)) {
			return;
		}
		this.config = config;
		try {
			this.client.close();
		} catch (_) {}
	}

	/**
	 * Re-initializes the underlying ImapFlow client if closed or previously connected.
	 * ImapFlow does not allow re-using an instance once connect() has been called.
	 */
	private initClient(accessToken?: string): void {
		if (this.client) {
			try {
				this.client.removeAllListeners?.();
				if (this.client.usable) {
					this.client.close();
				}
			} catch (_) {}
		}
		const client = new ImapFlow({
			host: this.config.imap_host,
			port: Number(this.config.imap_port),
			logger: false,
			secure: !!this.config?.imap_secure,
			auth: accessToken
				? { user: this.config.imap_username, accessToken }
				: {
						user: this.config.imap_username,
						pass: this.config.imap_password,
					},
			tls: { servername: this.config.imap_host },
			connectionTimeout: 30_000,
			greetingTimeout: 16_000,
			socketTimeout: 5 * 60_000,
			// ENABLE QRESYNC (RFC 7162) where offered: expunges arrive as
			// VANISHED with UIDs, and CONDSTORE mod-sequences are tracked.
			qresync: true,
		});
		this.client = client;

		// Attach default error handler so socket errors on idle connections don't crash the process
		client.on("error", (err) => {
			Logging.dev(
				`[ImapFlow] Connection error for ${this.config.imap_username}: ${err?.message || err}`,
			);
		});
		for (const name of FORWARDED_EVENTS) {
			(client as unknown as EventEmitter).on(name, (...args: unknown[]) => {
				// Ignore late events from a client that has been replaced.
				if (this.client === client) {
					this.events.emit(name, ...args);
				}
			});
		}

		this._capabilities = new CapabilityManager(this.client);
	}

	getConnection() {
		return this.client;
	}

	/**
	 * The CapabilityManager for this connection.
	 */
	get capabilities(): CapabilityManager {
		return this._capabilities;
	}

	/**
	 * Connect and authenticate, probing capabilities at both phases.
	 *
	 * ImapFlow's `connect()` opens the socket **and** authenticates in one call.
	 * The server greeting already populates `client.capabilities` (pre-login set).
	 * After authentication the server typically sends an updated capability list
	 * which ImapFlow stores automatically.
	 *
	 * We capture snapshots at both moments so the CapabilityManager can track
	 * what changed.
	 */
	async authenticate() {
		// If connection is already authenticated and usable, reuse immediately!
		if (this.isConnected()) {
			return;
		}
		// Concurrent callers share one in-flight connect. Without this, a second
		// caller would replace the client that the first is still connecting,
		// leaking its socket.
		this.connecting ??= this.connectFresh().finally(() => {
			this.connecting = undefined;
		});
		return this.connecting;
	}

	private connecting?: Promise<void>;

	private async connectFresh() {
		if (this.config.auth_type === "oauth2") {
			if (!this.config.getAccessToken) {
				throw new Error(
					`No access token source for ${this.config.imap_username}; sign in again`,
				);
			}
			// XOAUTH2 tokens expire: build every connection with a current one.
			this.initClient(await this.config.getAccessToken());
		} else if (
			(this.client as unknown as { _connectCalled?: boolean } | undefined)
				?._connectCalled ||
			!this.client.usable
		) {
			// ImapFlow strictly prohibits re-using an instance once connect() has been called.
			// If connect was previously called or client is not usable, create a fresh ImapFlow instance:
			this.initClient();
		}

		await this.client.connect();

		// After connect() completes, the client is already authenticated.
		// Capture the post-login snapshot as well.
		this._capabilities.probePostLogin();

		// Every connection starts without NOTIFY, so a reconnect sets it again.
		await this.armNotify(this.client);
	}

	// ----------- NOTIFY (RFC 5465) -----------

	/**
	 * Ask the server to report changes in every personal mailbox on this
	 * connection: STATUS for the others, EXISTS/EXPUNGE/FETCH for the selected
	 * one, LIST for created, deleted and renamed mailboxes. Servers without
	 * NOTIFY, or that refuse it, keep the folder watcher's polling unchanged.
	 */
	private async armNotify(client: ImapFlow): Promise<void> {
		const attributes = notifySetAttributes(
			this._capabilities.supports(ImapCapability.NOTIFY),
		);
		if (!attributes || this.client !== client) {
			return;
		}
		const flow = client as unknown as FlowInternals;
		this.hookNotify(client, flow);
		try {
			// A raw exec() does not leave IDLE by itself; it would wait for it.
			if (typeof flow.preCheck === "function") {
				await flow.preCheck();
			}
			const response = await flow.exec("NOTIFY", attributes);
			response?.next?.();
		} catch (error) {
			// One attempt per connection, so this logs once per connection.
			const { responseText, message } = (error ?? {}) as {
				responseText?: string;
				message?: string;
			};
			Logging.dev(
				`[ImapService] NOTIFY SET refused for ${this.config.imap_username}: ${responseText || message || error}; folders are polled instead`,
			);
			return;
		}
		if (this.client === client) {
			this.notifyClient = client;
			this.emitNotify({ kind: "ready" });
		}
	}

	/**
	 * Route the untagged responses NOTIFY sends at any time. ImapFlow only
	 * handles STATUS and LIST while its own command asked for them; outside a
	 * command they fall through to these connection-wide handlers.
	 */
	private hookNotify(client: ImapFlow, flow: FlowInternals) {
		if (this.notifyHooked.has(client)) {
			return;
		}
		this.notifyHooked.add(client);

		const decode = (raw: string) =>
			imapflowTools.normalizePath(
				client,
				imapflowTools.decodePath(client, raw),
			);
		const onStatus: UntaggedHandler = (untagged) => {
			if (this.client !== client) {
				return;
			}
			const found = parseNotifyStatus(untagged, decode);
			if (found) {
				this.emitNotify({ kind: "status", ...found });
			}
		};
		const onList: UntaggedHandler = (untagged) => {
			if (this.client !== client) {
				return;
			}
			const found = parseNotifyList(untagged, decode);
			if (found) {
				this.emitNotify({ kind: "list", ...found });
			}
		};
		flow.untaggedHandlers.STATUS = onStatus;
		flow.untaggedHandlers.LIST = onList;
		// * OK [NOTIFICATIONOVERFLOW]: the server turned NOTIFY off and dropped
		// what it had queued. Report it so a sweep catches up, and set it again.
		flow.sectionHandlers.NOTIFICATIONOVERFLOW = () => {
			if (this.client !== client || this.notifyClient !== client) {
				return;
			}
			this.notifyClient = null;
			this.emitNotify({ kind: "overflow" });
			void this.armNotify(client);
		};

		// A push can land while our own STATUS command for another folder runs;
		// ImapFlow would read it as that command's answer.
		const resolve = flow.getUntaggedHandler.bind(flow);
		flow.getUntaggedHandler = (command, attributes) => {
			const request = flow.currentRequest;
			if (
				command.toUpperCase() === "STATUS" &&
				request &&
				request.command?.toUpperCase() === "STATUS" &&
				isStatusForOtherMailbox(request.attributes, { attributes })
			) {
				return onStatus;
			}
			return resolve(command, attributes);
		};
	}

	private emitNotify(event: NotifyEvent) {
		this.events.emit(NOTIFY_EVENT, event);
	}

	/** True while NOTIFY SET is in force on the current connection. */
	isNotifying(): boolean {
		return this.notifyClient === this.client && this.isConnected();
	}

	/** Listen for NOTIFY pushes; listeners survive reconnects. */
	onNotify(handler: (event: NotifyEvent) => void) {
		this.events.on(NOTIFY_EVENT, handler);
		return this;
	}

	offNotify(handler: (event: NotifyEvent) => void) {
		this.events.off(NOTIFY_EVENT, handler);
		return this;
	}

	async logout() {
		try {
			if (this.client?.usable) {
				return await this.client.logout();
			}
		} catch (_) {}
	}

	async closeConnection() {
		try {
			if (this.client) {
				this.client.close();
			}
		} catch (_) {}
	}

	/**
	 * Require a capability before executing an operation. Throws
	 * `CapabilityNotSupportedError` when the server doesn't advertise it.
	 */
	requireCapability(
		cap: ImapCapability | string,
		operationName?: string,
	): void {
		this._capabilities.require(cap, operationName);
	}
	/**
	 * Prefixes of the other-users and shared namespaces the server's NAMESPACE
	 * answer named (AirSend: "Shared/"), which imapflow keeps after login.
	 */
	private foreignNamespacePrefixes(): string[] {
		type Ns = { prefix?: string } | undefined;
		const namespaces = (
			this.client as unknown as {
				namespaces?: { other?: Ns[] | false; shared?: Ns[] | false };
			}
		).namespaces;
		return [...(namespaces?.other || []), ...(namespaces?.shared || [])]
			.map((ns) => ns?.prefix ?? "")
			.filter(Boolean);
	}

	/** LIST, with folders of the shared namespaces marked so they get no role. */
	private async listBoxes(): Promise<ListResponse[]> {
		return markSharedNamespace(
			await this.client.list(),
			this.foreignNamespacePrefixes(),
		);
	}

	async listMailboxes() {
		return this.listBoxes();
	}
	isSelectable(mailbox: ListResponse): boolean {
		const flags = Array.from(mailbox.flags ?? [], (f) =>
			String(f).toLowerCase(),
		);
		return !flags.includes("\\noselect") && !flags.includes("\\nonexistent");
	}
	async openedMailbox(mailbox = "INBOX") {
		return this.inMailbox(mailbox, async (client) => {
			const opened = client.mailbox;
			if (!opened || typeof opened !== "object") {
				throw new Error(`Could not open "${mailbox}"`);
			}
			return opened;
		});
	}
	async globalSync(email: string) {
		const emails: Record<
			string,
			{
				info: ListResponse;
				totalCount: number;
				uidNext: number | null;
				unreadCount: number;
				emails: EmailSummary[];
				hasMore: boolean;
			}
		> = {};
		if (!this.client.authenticated) {
			await this.authenticate();
		}
		const mailboxList = await this.listMailboxes();
		for (const mailbox of mailboxList) {
			if (!this.isSelectable(mailbox)) {
				emails[folderResultKey(emails, mailbox)] = {
					info: mailbox,
					totalCount: 0,
					uidNext: null,
					unreadCount: 0,
					emails: [],
					hasMore: false,
				};
				continue;
			}
			const data = await this.selectMailbox(mailbox.path);
			emails[folderResultKey(emails, mailbox)] = {
				info: mailbox,
				totalCount: data.totalCount,
				uidNext: data.uidNext,
				unreadCount: data.unseenCount,
				emails: data.emails.reverse(),
				hasMore: data.hasMore,
			};
		}
		return {
			email,
			mailboxList,
			messages: emails,
		};
	}
	async syncFolders(): Promise<SyncedFolder[] | null> {
		const mailboxList = await this.listMailboxes();
		const response: SyncedFolder[] = [];
		let id = 1;
		for (const mailbox of mailboxList) {
			let totalCount = 0;
			let unseenCount = 0;
			let uidValidity: number | null = null;
			let uidNext: number | null = null;
			let highestModseq: string | null = null;

			if (this.isSelectable(mailbox)) {
				const lock = await this.client.getMailboxLock(mailbox.path, {});
				try {
					const opened = this.client.mailbox;
					if (opened) {
						totalCount = opened.exists;
						uidValidity = opened.uidValidity
							? Number(opened.uidValidity)
							: null;
						uidNext = opened.uidNext ?? null;
						highestModseq = opened.highestModseq
							? String(opened.highestModseq)
							: null;
					}
					if (totalCount > 0) {
						const unseen = await this.listUnseenOnly();
						unseenCount = Array.isArray(unseen) ? unseen.length : 0;
					}
				} finally {
					lock.release();
				}
			}

			response.push({
				id,
				...mailbox,
				total_count: totalCount,
				unseen_count: unseenCount,
				uidValidity,
				uidNext,
				highestModseq,
			});
			id++;
		}
		return response;
	}
	async syncEmailsInMailbox(mailbox = "INBOX") {
		return this.selectMailbox(mailbox);
	}
	async synceSingleFolder(mailbox = "INBOX") {
		const { emails, unseenCount } = await this.inMailbox(
			mailbox,
			async (client) => {
				const opened = client.mailbox;
				if (!opened || typeof opened !== "object") {
					throw new Error(`Could not open "${mailbox}"`);
				}
				const unseen =
					opened.exists > 0
						? await client.search({ seen: false }, { uid: true })
						: [];
				return { emails: opened, unseenCount: unseen };
			},
		);
		return {
			path: emails.path,
			name: mailbox,
			delimiter: emails.delimiter,
			flags: Array.from(emails.flags ?? []),
			specialUse: emails.specialUse,
			listed: emails.listed,
			subscribed: emails.subscribed,
			totalCount: emails.exists,
			unreadCount: Array.isArray(unseenCount) ? unseenCount.length : 0,
			uidNext: emails.uidNext,
			uidValidity: Number(emails.uidValidity),
			highestModseq: emails.highestModseq
				? String(emails.highestModseq)
				: undefined,
		};
	}
	async selectMailbox(mailbox = "INBOX", offset = 0, limit = 50) {
		const skip = Math.max(0, Math.floor(Number(offset) || 0));
		const size = Math.max(1, Math.floor(Number(limit) || 50));

		// Everything runs under one lock: on the shared per-user connection a
		// concurrent request could otherwise SELECT another folder in between.
		return this.inMailbox(mailbox, async (client) => {
			const opened = client.mailbox;
			if (!opened || typeof opened !== "object") {
				throw new Error(`Could not open "${mailbox}"`);
			}
			const { exists: totalCount, uidNext, uidValidity, flags } = opened;
			const emails: EmailSummary[] = [];
			const endSeq = totalCount - skip;
			const unseen =
				totalCount > 0
					? await client.search({ seen: false }, { uid: true })
					: [];
			const unseenCount = Array.isArray(unseen) ? unseen.length : 0;

			if (endSeq < 1) {
				return {
					emails,
					totalCount,
					unseenCount,
					hasMore: false,
					uidNext,
					uidValidity,
					flags,
				};
			}

			const startSeq = Math.max(endSeq - size + 1, 1);
			for await (const message of client.fetch(
				`${startSeq}:${endSeq}`,
				MESSAGE_QUERY,
			)) {
				emails.push(toEmailSummary(message));
			}

			return {
				emails,
				totalCount,
				unseenCount,
				hasMore: startSeq > 1,
				uidNext,
				uidValidity,
				flags,
			};
		});
	}
	async withMailbox<T>(
		path: string,
		run: (box: MailboxSession) => Promise<T>,
	): Promise<T> {
		const lock = await this.client.getMailboxLock(path, {});
		try {
			const opened = this.client.mailbox;
			if (!opened || typeof opened !== "object") {
				throw new Error(`Could not open "${path}"`);
			}
			return await run({
				info: {
					exists: opened.exists,
					uidNext: opened.uidNext,
					uidValidity: Number(opened.uidValidity),
					highestModseq: opened.highestModseq
						? String(opened.highestModseq)
						: null,
				},
				fetch: async (range, byUid) => {
					const found: EmailSummary[] = [];
					for await (const message of this.client.fetch(range, MESSAGE_QUERY, {
						uid: byUid,
					})) {
						found.push(toEmailSummary(message));
					}
					return found;
				},
				flags: async (uids) => {
					const current = new Map<number, string[]>();
					if (uids.length === 0) {
						return current;
					}
					for await (const message of this.client.fetch(
						uids.join(","),
						{ uid: true, flags: true },
						{ uid: true },
					)) {
						current.set(message.uid, Array.from(message.flags ?? []));
					}
					return current;
				},
				search: async (query) => {
					const found = await this.client.search(query, { uid: true });
					return Array.isArray(found) ? found : [];
				},
				seqOf: async (uid) => {
					const message = await this.client.fetchOne(
						String(uid),
						{ uid: true },
						{ uid: true },
					);
					return message && message.uid === uid ? message.seq : null;
				},
			});
		} finally {
			lock.release();
		}
	}
	/**
	 * STATUS through imapflow or, with STATUS=SIZE, one raw STATUS that also
	 * returns the folder size. The selected folder keeps imapflow's STATUS
	 * (it also updates the open mailbox) plus a SIZE-only STATUS.
	 */
	private async statusOf(
		path: string,
		items: StatusItem[],
	): Promise<SizedStatus | false> {
		const query: Partial<Record<StatusItem, boolean>> = {};
		for (const item of items) query[item] = true;
		if (!this._capabilities.supports(ImapCapability.STATUS_SIZE)) {
			return this.client.status(path, query);
		}
		const selected = this.client.mailbox;
		if (selected && typeof selected === "object" && selected.path === path) {
			const found = await this.client.status(path, query);
			const { size } = await statusWithSize(this.client, path, []);
			return found && { ...found, size };
		}
		return statusWithSize(this.client, path, items);
	}
	private async readStatus(
		path: string,
		withModseq: boolean,
	): Promise<FolderStatus["status"]> {
		try {
			const found = await this.statusOf(path, [
				"messages",
				"unseen",
				"uidNext",
				"uidValidity",
				...(withModseq ? (["highestModseq"] as const) : []),
			]);
			if (!found) {
				return null;
			}
			return {
				messages: found.messages ?? 0,
				unseen: found.unseen ?? 0,
				uidNext: found.uidNext ?? 0,
				uidValidity: Number(found.uidValidity ?? 0),
				highestModseq: found.highestModseq ? String(found.highestModseq) : null,
				...(found.size !== undefined ? { size: found.size } : {}),
			};
		} catch {
			return null;
		}
	}
	async folderStatuses(): Promise<FolderStatus[]> {
		const withModseq = this.client.capabilities.has("CONDSTORE");
		const boxes = await this.listBoxes();
		const result: FolderStatus[] = [];
		for (const box of boxes) {
			result.push({
				box,
				status: this.isSelectable(box)
					? await this.readStatus(box.path, withModseq)
					: null,
			});
		}
		return result;
	}
	async pathStatuses(
		paths: string[],
	): Promise<{ path: string; status: FolderStatus["status"] }[]> {
		const withModseq = this.client.capabilities.has("CONDSTORE");
		const result: { path: string; status: FolderStatus["status"] }[] = [];
		for (const path of paths) {
			result.push({ path, status: await this.readStatus(path, withModseq) });
		}
		return result;
	}
	async focus(path: string): Promise<void> {
		const current = this.client.mailbox;
		if (current && typeof current === "object" && current.path === path) {
			return;
		}
		const lock = await this.client.getMailboxLock(path, {});
		lock.release();
	}
	async listUnseenOnly() {
		return this.client.search({ seen: false }, { uid: true });
	}
	async searchMailbox() {
		return this.client.search({ seen: false }, { uid: true });
	}

	async fetchMessages(mailbox = "INBOX") {
		return this.inMailbox(mailbox, async (client) => {
			const messages: FetchMessageObject[] = [];
			const opened = client.mailbox;
			if (!opened || typeof opened !== "object" || !opened.exists) {
				return messages;
			}
			for await (const msg of client.fetch("1:*", {
				envelope: true,
				uid: true,
				flags: true,
			})) {
				messages.push(msg);
			}
			return messages;
		});
	}
	async fetchMessage(mailbox: string, uid: number) {
		const lock = await this.client.getMailboxLock(mailbox, {});
		try {
			const message = await this.client.fetchOne(String(uid), MESSAGE_QUERY, {
				uid: true,
			});
			if (!message) {
				throw new Error(`Message ${uid} was not found in ${mailbox}`);
			}
			const source = await this.client.download(String(uid), undefined, {
				uid: true,
			});
			const raw = await streamToBuffer(source.content);
			const [parsed, dmarcVerified] = await Promise.all([
				simpleParser(raw),
				dmarcPassByDkim(raw),
			]);
			return {
				summary: toEmailSummary(message),
				parsed,
				/** This server's own DKIM check found the mail DMARC-aligned (dmarc.helper.ts). */
				dmarcVerified,
			};
		} finally {
			lock.release();
		}
	}
	async fetchMessageBody(mailbox: string, uid: string, is_parsed = false) {
		const lock = await this.client.getMailboxLock(mailbox, {});
		try {
			const source = await this.client.download(uid, undefined, { uid: true });
			if (is_parsed) {
				return await simpleParser(source.content);
			}
			// Collect bytes first: decoding chunk by chunk splits multi-byte
			// characters that straddle a chunk boundary.
			const chunks: Buffer[] = [];
			for await (const chunk of source.content) {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			}
			return Buffer.concat(chunks).toString("utf8");
		} finally {
			lock.release();
		}
	}
	async fetchMessageHeaders(
		mailbox: string,
		uid: string,
		headerKeys?: string[],
	) {
		const msg = await this.inMailbox(mailbox, (client) =>
			client.fetchOne(
				uid,
				{
					uid: true,
					headers: headerKeys ?? true,
				},
				{ uid: true },
			),
		);
		if (!msg) return null;
		return {
			uid: msg.uid,
			headers: msg.headers?.toString() ?? null,
		};
	}

	/**
	 * Download a specific attachment by its MIME part number.
	 * The part number comes from `bodyStructure.part` in a fetch response.
	 */
	async downloadPart(
		mailbox: string,
		uid: string,
		part: string,
		send: (
			meta: { contentType?: string; filename?: string },
			content: Readable,
		) => Promise<void>,
	) {
		const lock = await this.client.getMailboxLock(mailbox, {});
		try {
			const { meta, content } = await this.client.download(uid, part, {
				uid: true,
			});
			if (!content) {
				throw new Error(`Attachment part ${part} was not found`);
			}
			await send(meta, content);
		} finally {
			lock.release();
		}
	}

	/**
	 * The raw RFC 822 source of one message, byte for byte. The size is checked
	 * first so a message larger than `maxBytes` is never pulled into memory.
	 */
	async fetchMessageSource(
		mailbox: string,
		uid: string,
		maxBytes: number,
	): Promise<Buffer> {
		return this.inMailbox(mailbox, async (client) => {
			const notFound = () =>
				Object.assign(new Error(`Message ${uid} was not found in ${mailbox}`), {
					status: 404,
				});
			const info = await client.fetchOne(
				uid,
				{ uid: true, size: true },
				{ uid: true },
			);
			if (!info) throw notFound();
			if ((info.size ?? 0) > maxBytes) {
				const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;
				throw Object.assign(
					new Error(
						`This message is ${mb(info.size ?? 0)}; the source can only be shown for messages up to ${mb(maxBytes)}`,
					),
					{ status: 413 },
				);
			}
			const message = await client.fetchOne(
				uid,
				{ uid: true, source: true },
				{ uid: true },
			);
			if (!message || !message.source) throw notFound();
			return message.source;
		});
	}

	/**
	 * Download multiple attachment parts at once.
	 */
	async downloadManyAttachments(
		mailbox: string,
		uid: string,
		partIds: string[],
	) {
		return this.inMailbox(mailbox, (client) =>
			client.downloadMany(uid, partIds, { uid: true }),
		);
	}

	/**
	 * Flexible search with any combination of IMAP search criteria.
	 *
	 * @example
	 *   // Unread messages from a specific sender
	 *   searchMessages("INBOX", { seen: false, from: "alice@example.com" })
	 *
	 *   // Messages since a date, larger than 1MB
	 *   searchMessages("INBOX", { since: new Date("2025-01-01"), larger: 1048576 })
	 */
	async searchMessages(
		mailbox: string,
		query: SearchObject,
		useUid = true,
	): Promise<number[] | false> {
		return this.inMailbox(mailbox, (client) =>
			client.search(query, { uid: useUid }),
		);
	}

	/**
	 * Fetch specific messages by a list of UIDs.
	 */
	async fetchMessagesByUids(
		mailbox: string,
		uids: number[],
		query: FetchQueryObject = {
			envelope: true,
			uid: true,
			flags: true,
			bodyStructure: true,
		},
	): Promise<FetchMessageObject[]> {
		return this.inMailbox(mailbox, (client) =>
			client.fetchAll(uids, query, { uid: true }),
		);
	}

	/**
	 * Fetch detailed enriched email message summaries for a list of UIDs.
	 */
	async fetchDetailedMessagesByUids(mailbox: string, uids: number[]) {
		if (!uids || uids.length === 0) {
			return [];
		}
		return this.withMailbox(mailbox, (box) => box.fetch(uids.join(","), true));
	}

	/**
	 * Append (upload) a message to a mailbox. Useful for saving drafts or
	 * copying a composed message to the Sent folder.
	 */
	async appendMessage(
		mailbox: string,
		rawMessage: string | Buffer,
		flags?: string[],
		internalDate?: Date | string,
	) {
		return this.client.append(mailbox, rawMessage, flags, internalDate);
	}

	/**
	 * List mailboxes as a tree structure (parent → children hierarchy).
	 */
	async listMailboxTree(): Promise<ListTreeResponse> {
		const tree = await this.client.listTree();
		markSharedNamespace(tree.folders ?? [], this.foreignNamespacePrefixes());
		return tree;
	}

	/**
	 * List only subscribed mailboxes (uses LIST with SUBSCRIBED return).
	 * Falls back to full list if LIST-EXTENDED is unavailable.
	 */
	async listSubscribedMailboxes(): Promise<ListResponse[]> {
		const allBoxes = await this.listBoxes();
		return allBoxes.filter((box) => box.subscribed);
	}

	/**
	 * Set custom flags (keywords) on messages — e.g. $Starred, $Important.
	 */
	async setCustomFlags(uids: number[], flags: string[], mailbox = "INBOX") {
		if (uids.length === 0) {
			return true;
		}
		const done = await this.inMailbox(mailbox, (client) =>
			client.messageFlagsAdd(uids.join(","), flags, { uid: true }),
		);
		return this.confirmed("add flags", mailbox, done);
	}

	/**
	 * Remove custom flags (keywords) from messages.
	 */
	async removeCustomFlags(uids: number[], flags: string[], mailbox = "INBOX") {
		if (uids.length === 0) {
			return true;
		}
		const done = await this.inMailbox(mailbox, (client) =>
			client.messageFlagsRemove(uids.join(","), flags, { uid: true }),
		);
		return this.confirmed("remove flags", mailbox, done);
	}

	/**
	 * Replace all flags on messages with the given set.
	 */
	async setFlags(uids: number[], flags: string[], mailbox = "INBOX") {
		if (uids.length === 0) {
			return true;
		}
		const done = await this.inMailbox(mailbox, (client) =>
			client.messageFlagsSet(uids.join(","), flags, { uid: true }),
		);
		return this.confirmed("replace flags", mailbox, done);
	}

	/**
	 * Get server identification info (RFC 2971 ID extension).
	 */
	async getServerInfo() {
		if (!this._capabilities.supports(ImapCapability.ID)) {
			return null;
		}
		return this.client.serverInfo;
	}

	/**
	 * Send a NOOP command. Useful for keep-alive or triggering
	 * pending server notifications.
	 */
	async noop() {
		return this.client.noop();
	}

	/**
	 * Get connection statistics (bytes sent/received).
	 */
	getConnectionStats(reset = false) {
		return this.client.stats(reset);
	}

	/**
	 * Check if the connection is currently authenticated and usable.
	 */
	isConnected(): boolean {
		return !!this.client.authenticated && this.client.usable;
	}

	/**
	 * Check if the connection is currently idling.
	 */
	isIdling(): boolean {
		return this.client.idling;
	}

	isPushing(path?: string): boolean {
		const mailbox = this.client.mailbox;
		return (
			this.isIdling() &&
			this._capabilities.supports(ImapCapability.IDLE) &&
			(!path ||
				(Boolean(mailbox) && (mailbox as { path: string }).path === path))
		);
	}

	/**
	 * Get the currently selected mailbox (or false if none).
	 */
	getCurrentMailbox() {
		return this.client.mailbox;
	}

	/** True when the server offers native thread ids (OBJECTID or Gmail). */
	hasNativeThreadIds(): boolean {
		const caps = this.client.capabilities;
		return caps.has("OBJECTID") || caps.has("X-GM-EXT-1");
	}

	/** True when the server can thread by references itself (RFC 5256). */
	hasServerThreading(): boolean {
		return this.client.capabilities.has("THREAD=REFERENCES");
	}

	private threadQuery(): FetchQueryObject {
		return {
			...MESSAGE_QUERY,
			headers: ["references"],
			...(this.hasNativeThreadIds() ? { threadId: true } : {}),
		};
	}

	/**
	 * The newest `window` messages of a folder, with threading headers.
	 */
	async fetchRecentThreadMessages(path: string, window: number) {
		return this.inMailbox(path, async (client) => {
			const opened = client.mailbox;
			if (!opened || typeof opened !== "object") {
				throw new Error(`Could not open "${path}"`);
			}
			const info = {
				exists: opened.exists,
				uidValidity: Number(opened.uidValidity),
				uidNext: opened.uidNext,
				highestModseq: opened.highestModseq
					? String(opened.highestModseq)
					: null,
			};
			const messages: ThreadMessage[] = [];
			if (opened.exists > 0) {
				const start = Math.max(1, opened.exists - window + 1);
				for await (const message of client.fetch(
					`${start}:*`,
					this.threadQuery(),
				)) {
					messages.push(toThreadMessage(path, message));
				}
			}
			return { info, messages, windowComplete: opened.exists <= window };
		});
	}

	/** Specific messages of a folder, by UID, with threading headers. */
	async fetchThreadMessagesByUid(
		path: string,
		uids: number[],
	): Promise<ThreadMessage[]> {
		if (uids.length === 0) return [];
		return this.inMailbox(path, async (client) => {
			const found: ThreadMessage[] = [];
			for await (const message of client.fetch(
				uids.join(","),
				this.threadQuery(),
				{
					uid: true,
				},
			)) {
				found.push(toThreadMessage(path, message));
			}
			return found;
		});
	}

	/** UIDs in a folder matching a search, or [] when the server refuses it. */
	async searchUids(path: string, query: SearchObject): Promise<number[]> {
		try {
			return await this.uidsWhere(path, query);
		} catch {
			return [];
		}
	}

	/**
	 * Server-side threading: UID THREAD REFERENCES (RFC 5256) over a UID range.
	 * Returns groups of UIDs, or null when the server lacks or refuses it.
	 */
	async serverThreads(
		path: string,
		uidRange: string,
	): Promise<number[][] | null> {
		if (!this.hasServerThreading()) return null;
		try {
			return await this.inMailbox(path, async (client) => {
				const groups: number[][] = [];
				const response = await (client as unknown as FlowInternals).exec(
					"UID THREAD",
					[
						{ type: "ATOM", value: "REFERENCES" },
						// Every RFC 5256 server must accept US-ASCII; no string criteria follow.
						{ type: "ATOM", value: "US-ASCII" },
						{ type: "ATOM", value: "UID" },
						{ type: "SEQUENCE", value: uidRange },
					],
					{
						untagged: {
							THREAD: async (untagged: UntaggedResponse) => {
								for (const branch of untagged?.attributes ?? []) {
									const uids = flattenThread(branch, []);
									if (uids.length > 0) groups.push(uids);
								}
							},
						},
					},
				);
				response?.next?.();
				return groups;
			});
		} catch (error) {
			Logging.dev(
				`[serverThreads] ${path}: ${error instanceof Error ? error.message : error}`,
			);
			return null;
		}
	}

	/** True when CONDSTORE (RFC 7162) is enabled on this connection. */
	condstoreEnabled(): boolean {
		const enabled = (this.client as unknown as { enabled?: Set<string> })
			.enabled;
		return Boolean(enabled?.has("CONDSTORE"));
	}

	/**
	 * Flags changed since `modseq` across the whole currently selected folder
	 * (FETCH ... CHANGEDSINCE), plus, with QRESYNC, the UIDs expunged since
	 * (VANISHED). Call it only inside withMailbox(): it uses the selection
	 * and lock that call already holds. Returns null without CONDSTORE.
	 */
	async changesSinceInSelected(modseq: string): Promise<{
		flags: Map<number, string[]>;
		vanished: number[];
		/** False without QRESYNC: expunges are then not reported here. */
		vanishedReported: boolean;
	} | null> {
		const selected = this.client.mailbox;
		if (!this.condstoreEnabled() || !selected || typeof selected !== "object") {
			return null;
		}
		const qresync = Boolean(
			(this.client as unknown as { enabled?: Set<string> }).enabled?.has(
				"QRESYNC",
			),
		);
		const path = selected.path;
		const vanished: number[] = [];
		const onVanished = (event: {
			path?: string;
			uid?: number;
			vanished?: boolean;
		}) => {
			if (
				event?.vanished &&
				event.path === path &&
				typeof event.uid === "number"
			) {
				vanished.push(event.uid);
			}
		};
		const flags = new Map<number, string[]>();
		this.events.on("expunge", onVanished);
		try {
			for await (const message of this.client.fetch(
				"1:*",
				{ uid: true, flags: true },
				{ uid: true, changedSince: BigInt(modseq) },
			)) {
				flags.set(message.uid, Array.from(message.flags ?? []));
			}
		} finally {
			this.events.off("expunge", onVanished);
		}
		return { flags, vanished, vanishedReported: qresync };
	}

	/** True when the server can sort itself (RFC 5256 SORT). */
	hasServerSort(): boolean {
		return this.client.capabilities.has("SORT");
	}

	/**
	 * Server-side sorting: UID SORT (RFC 5256). Returns every matching UID in
	 * sorted order, or null when the server lacks or refuses SORT.
	 */
	async serverSort(
		path: string,
		key: "ARRIVAL" | "DATE" | "FROM" | "SUBJECT" | "SIZE" | "TO" | "CC",
		reverse: boolean,
		query?: SearchObject,
	): Promise<number[] | null> {
		if (!this.hasServerSort()) return null;
		try {
			return await this.inMailbox(path, async (client) => {
				let criteria: unknown[] = [{ type: "ATOM", value: "ALL" }];
				if (query && Object.keys(query).length > 0) {
					// Reuse imapflow's own SEARCH compiler for the criteria. SORT takes
					// its charset as a fixed argument, so drop a leading CHARSET pair.
					const { searchCompiler } = require("imapflow/lib/search-compiler");
					criteria = searchCompiler(client, query);
					const first = criteria[0] as { value?: string } | undefined;
					if (first?.value === "CHARSET") criteria = criteria.slice(2);
				}
				const program = [
					...(reverse ? [{ type: "ATOM", value: "REVERSE" }] : []),
					{ type: "ATOM", value: key },
				];
				// ESORT (RFC 5267): the UIDs come back as one compact ESEARCH set.
				const run = async (charset: string, extended: boolean) => {
					const sorted: number[] = [];
					const response = await (client as unknown as FlowInternals).exec(
						"UID SORT",
						[
							...(extended ? ESORT_RETURN : []),
							program,
							{ type: "ATOM", value: charset },
							...criteria,
						],
						{
							untagged: {
								SORT: async (untagged: UntaggedResponse) => {
									for (const attribute of untagged?.attributes ?? []) {
										const value = (attribute as { value?: unknown } | null)
											?.value;
										if (typeof value === "string" && /^\d+$/.test(value)) {
											sorted.push(Number(value));
										}
									}
								},
								ESEARCH: async (untagged: UntaggedResponse) => {
									sorted.push(...parseEsort(untagged).uids);
								},
							},
						},
					);
					response?.next?.();
					return sorted;
				};
				const attempt = async (extended: boolean) => {
					try {
						return await run("UTF-8", extended);
					} catch (error) {
						// Every RFC 5256 server must accept US-ASCII; UTF-8 is optional.
						const ascii =
							// biome-ignore lint/suspicious/noControlCharactersInRegex: the range is the whole US-ASCII set, so \x00 is its lower bound
							JSON.stringify(criteria).match(/[^\x00-\x7f]/) === null;
						if (!ascii) throw error;
						return run("US-ASCII", extended);
					}
				};
				const esort = this._capabilities.supports(ImapCapability.ESORT);
				try {
					return await attempt(esort);
				} catch (error) {
					// A server that advertises ESORT but refuses RETURN: plain SORT.
					if (!esort) throw error;
					return attempt(false);
				}
			});
		} catch (error) {
			Logging.dev(
				`[serverSort] ${path}: ${error instanceof Error ? error.message : error}`,
			);
			return null;
		}
	}

	private async inMailbox<T>(
		path: string,
		run: (client: ImapFlow) => Promise<T>,
	): Promise<T> {
		const lock = await this.client.getMailboxLock(path, {});
		try {
			return await run(this.client);
		} finally {
			lock.release();
		}
	}

	private async requireFolder(path: string) {
		const boxes = await this.listBoxes();
		if (!boxes.some((box) => box.path === path)) {
			throw new Error(`The folder "${path}" does not exist on the server`);
		}
	}

	private confirmed<T>(action: string, mailbox: string, result: T | false): T {
		if (result === false) {
			throw new Error(
				`The server rejected the request to ${action} in "${mailbox}"`,
			);
		}
		return result;
	}

	private async uidsWhere(
		path: string,
		query: SearchObject,
	): Promise<number[]> {
		return this.inMailbox(path, async (client) => {
			const found = await client.search(query, { uid: true });
			return Array.isArray(found) ? found : [];
		});
	}

	async deleteMessages(uids: number[], mailbox = "INBOX") {
		if (uids.length === 0) {
			return true;
		}
		const done = await this.inMailbox(mailbox, (client) =>
			client.messageDelete(uids.join(","), { uid: true }),
		);
		return this.confirmed("delete messages", mailbox, done);
	}
	async deleteAllMessages(mailbox = "INBOX") {
		const uids = await this.uidsWhere(mailbox, { all: true });
		for (let i = 0; i < uids.length; i += UID_BATCH) {
			await this.deleteMessages(uids.slice(i, i + UID_BATCH), mailbox);
		}
		return uids;
	}
	async moveMessage(
		uid: number[],
		currentMailbox: string,
		targetMailbox: string,
	) {
		if (uid.length === 0) {
			return true;
		}
		await this.requireFolder(targetMailbox);
		const range = uid.join(",");
		const moved = await this.inMailbox(currentMailbox, async (client) => {
			if (client.capabilities.has("MOVE")) {
				return client.messageMove(range, targetMailbox, { uid: true });
			}
			const copied = await client.messageCopy(range, targetMailbox, {
				uid: true,
			});
			if (!copied) {
				return false;
			}
			const removed = await client.messageDelete(range, { uid: true });
			return removed ? copied : false;
		});
		return this.confirmed(
			`move messages to "${targetMailbox}"`,
			currentMailbox,
			moved,
		);
	}

	async moveAllMessages(currentMailbox: string, targetMailbox: string) {
		const uids = await this.uidsWhere(currentMailbox, { all: true });
		for (let i = 0; i < uids.length; i += UID_BATCH) {
			await this.moveMessage(
				uids.slice(i, i + UID_BATCH),
				currentMailbox,
				targetMailbox,
			);
		}
		return uids;
	}
	async copyMailToOtherMailbox(
		uid: number[],
		destination: string,
		source = "INBOX",
	) {
		if (uid.length === 0) {
			return true;
		}
		await this.requireFolder(destination);
		const copied = await this.inMailbox(source, (client) =>
			client.messageCopy(uid.join(","), destination, { uid: true }),
		);
		return this.confirmed(`copy messages to "${destination}"`, source, copied);
	}

	async markAsRead(uid: number[], mailbox = "INBOX") {
		return this.setCustomFlags(uid, ["\\Seen"], mailbox);
	}
	async markAsUnread(uid: number[], mailbox = "INBOX") {
		return this.removeCustomFlags(uid, ["\\Seen"], mailbox);
	}
	async markAllAsRead(mailbox: string) {
		const unread = await this.uidsWhere(mailbox, { seen: false });
		for (let i = 0; i < unread.length; i += UID_BATCH) {
			await this.markAsRead(unread.slice(i, i + UID_BATCH), mailbox);
		}
		return unread;
	}

	async markAllAsUnread(mailbox: string) {
		const read = await this.uidsWhere(mailbox, { seen: true });
		for (let i = 0; i < read.length; i += UID_BATCH) {
			await this.markAsUnread(read.slice(i, i + UID_BATCH), mailbox);
		}
		return read;
	}
	/** Create a folder, with a special use (RFC 6154) when one is given. */
	async createMailbox(
		mailbox: string,
		specialUse: CreatableSpecialUse | null = null,
	) {
		return createFolder(
			this.client,
			mailbox,
			specialUse,
			this._capabilities.supports(ImapCapability.CREATE_SPECIAL_USE),
		);
	}

	async deleteMailbox(mailbox: string) {
		return this.client.mailboxDelete(mailbox);
	}

	async renameMailbox(oldName: string, newName: string) {
		return this.client.mailboxRename(oldName, newName);
	}

	async subscribeMailbox(mailbox: string) {
		return this.client.mailboxSubscribe(mailbox);
	}

	async unsubscribeMailbox(mailbox: string) {
		return this.client.mailboxUnsubscribe(mailbox);
	}

	async listMailboxStatuses() {
		const mailboxes = [];
		for await (const box of await this.listBoxes()) {
			mailboxes.push(box);
		}
		return mailboxes;
	}

	async getMailboxStatus(mailbox: string) {
		return this.statusOf(mailbox, [
			"messages",
			"recent",
			"unseen",
			"uidNext",
			"uidValidity",
		]);
	}

	// ----------- ACL (RFC 4314), read-only -----------

	/** The user's rights on a folder (MYRIGHTS); null without ACL. */
	async folderRights(path: string): Promise<FolderRights | null> {
		if (!this._capabilities.supports(ImapCapability.ACL)) return null;
		return myRights(this.client, path);
	}

	/** MYRIGHTS for several folders; empty without ACL. */
	async foldersRights(paths: string[]): Promise<Map<string, FolderRights>> {
		if (!this._capabilities.supports(ImapCapability.ACL)) return new Map();
		return rightsOf(this.client, paths);
	}

	/** Every identifier's rights on a folder (GETACL); needs the "a" right. */
	async folderAcl(path: string): Promise<AclEntry[]> {
		this.requireCapability(ImapCapability.ACL, "getAcl");
		return getAcl(this.client, path);
	}

	// ----------- METADATA (RFC 5464) -----------

	/** Folder annotations need METADATA; server ones ("") METADATA-SERVER too. */
	private requireMetadata(path: string, operation: string) {
		const features = this._capabilities.getFeatures();
		if (path === "" ? !features.metadataServer : !features.metadata) {
			throw new CapabilityNotSupportedError(
				path === "" ? ImapCapability.METADATA_SERVER : ImapCapability.METADATA,
				operation,
			);
		}
	}

	async getFolderMetadata(
		path: string,
		entries: string[],
		options?: MetadataReadOptions,
	) {
		this.requireMetadata(path, "getMetadata");
		return getMetadata(this.client, path, entries, options);
	}

	async setFolderMetadata(
		path: string,
		entries: Record<string, string | null>,
	) {
		this.requireMetadata(path, "setMetadata");
		return setMetadata(this.client, path, entries);
	}

	// ----------- PREVIEW (RFC 8970) -----------

	/** True when list responses can carry server previews. */
	hasPreview(): boolean {
		return this._capabilities.supports(ImapCapability.PREVIEW);
	}

	/**
	 * Server previews of a page of messages, one UID FETCH for all of them.
	 * Empty without PREVIEW or when the server refuses the fetch.
	 */
	async fetchPreviews(
		path: string,
		uids: number[],
	): Promise<Map<number, string>> {
		if (!this.hasPreview() || uids.length === 0) return new Map();
		try {
			return await this.inMailbox(path, (client) =>
				fetchPreviews(client, uids),
			);
		} catch (error) {
			Logging.dev(
				`[fetchPreviews] ${path}: ${error instanceof Error ? error.message : error}`,
			);
			return new Map();
		}
	}

	// ----------- Quota Management -----------

	async getQuota(mailbox: string) {
		this.requireCapability(ImapCapability.QUOTA, "getQuota");
		return this.client.getQuota(mailbox);
	}

	// ----------- Capability-Guarded Operations -----------

	/**
	 * Start IMAP IDLE on the currently selected mailbox.
	 * Requires the IDLE capability (RFC 2177).
	 */
	async startIdle(): Promise<boolean> {
		this.requireCapability(ImapCapability.IDLE, "startIdle");
		return this.client.idle();
	}

	/**
	 * Move messages using the MOVE extension (RFC 6851).
	 * Falls back to COPY+DELETE when MOVE is not available.
	 */
	async moveMessageSafe(
		uid: number[],
		currentMailbox: string,
		targetMailbox: string,
	) {
		return this.moveMessage(uid, currentMailbox, targetMailbox);
	}

	// ----------- Event Registration & Cleanup -----------

	public lastActivity: number = Date.now();

	public touch() {
		this.lastActivity = Date.now();
	}

	/**
	 * Register a listener for the `exists` event (new message count change).
	 * Fires when the number of messages in the currently selected mailbox changes.
	 */
	onNewMessage(
		handler: (data: { path: string; count: number; prevCount: number }) => void,
	) {
		this.events.on("exists", handler);
		return this;
	}

	/**
	 * Remove a listener for the `exists` event to prevent memory leaks.
	 */
	offNewMessage(
		handler: (data: { path: string; count: number; prevCount: number }) => void,
	) {
		this.events.off("exists", handler);
		return this;
	}

	/**
	 * Register a listener for the `expunge` event (message deleted on server).
	 */
	onMessageExpunged(
		handler: (data: {
			path: string;
			seq?: number;
			uid?: number;
			vanished: boolean;
		}) => void,
	) {
		this.events.on("expunge", handler);
		return this;
	}

	/**
	 * Remove a listener for the `expunge` event to prevent memory leaks.
	 */
	offMessageExpunged(
		handler: (data: {
			path: string;
			seq?: number;
			uid?: number;
			vanished: boolean;
		}) => void,
	) {
		this.events.off("expunge", handler);
		return this;
	}

	/**
	 * Register a listener for the `flags` event (flags updated on a message).
	 */
	onFlagsUpdated(
		handler: (data: {
			path: string;
			seq: number;
			uid?: number;
			flags: Set<string>;
		}) => void,
	) {
		this.events.on("flags", handler);
		return this;
	}

	/**
	 * Remove a listener for the `flags` event to prevent memory leaks.
	 */
	offFlagsUpdated(
		handler: (data: {
			path: string;
			seq: number;
			uid?: number;
			flags: Set<string>;
		}) => void,
	) {
		this.events.off("flags", handler);
		return this;
	}

	/**
	 * Register a listener for connection close.
	 */
	onClose(handler: () => void) {
		this.events.on("close", handler);
		return this;
	}

	/**
	 * Remove a listener for connection close.
	 */
	offClose(handler: () => void) {
		this.events.off("close", handler);
		return this;
	}

	/**
	 * Register a listener for connection errors.
	 */
	onError(handler: (error: Error) => void) {
		this.events.on("error", handler);
		return this;
	}

	/**
	 * Remove a listener for connection errors.
	 */
	offError(handler: (error: Error) => void) {
		this.events.off("error", handler);
		return this;
	}

	/**
	 * Fetches lightweight envelope and parsed headers for the latest inbound message
	 * in a mailbox (used for vacation reply evaluation and push notifications).
	 */
	async fetchLatestMessageContext(mailbox = "INBOX"): Promise<{
		fromAddress: string;
		toAddress?: string;
		subject: string;
		messageId?: string;
		headers?: Record<string, string | string[] | undefined>;
	} | null> {
		try {
			const msg = await this.inMailbox(mailbox, async (client) => {
				const selected = client.mailbox;
				const total =
					selected && typeof selected === "object" ? selected.exists : 0;
				if (total === 0) return null;
				return client.fetchOne(`${total}`, {
					envelope: true,
					headers: true,
				});
			});
			if (!msg || !msg.envelope) return null;

			const fromAddress = msg.envelope.from?.[0]?.address || "";
			const toAddress = msg.envelope.to?.[0]?.address || "";
			const subject = msg.envelope.subject || "";
			const messageId = msg.envelope.messageId || "";

			// Parse raw headers buffer into key-value map if present
			const parsedHeaders: Record<string, string> = {};
			if (msg.headers) {
				const headerStr = msg.headers.toString("utf8");
				const lines = headerStr.split(/\r?\n/);
				let currentHeader = "";
				for (const line of lines) {
					if (/^\s/.test(line)) {
						if (currentHeader) {
							parsedHeaders[currentHeader] += ` ${line.trim()}`;
						}
					} else {
						const colonIdx = line.indexOf(":");
						if (colonIdx > 0) {
							currentHeader = line.substring(0, colonIdx).trim().toLowerCase();
							parsedHeaders[currentHeader] = line
								.substring(colonIdx + 1)
								.trim();
						}
					}
				}
			}

			return {
				fromAddress,
				toAddress,
				subject,
				messageId,
				headers: parsedHeaders,
			};
		} catch (error) {
			Logging.dev(
				`[fetchLatestMessageContext] Error: ${error instanceof Error ? error.message : undefined}`,
			);
			return null;
		}
	}

	/**
	 * Remove all event listeners to prevent memory leaks on cleanup.
	 */
	removeAllListeners() {
		for (const name of FORWARDED_EVENTS) {
			this.events.removeAllListeners(name);
		}
		this.events.removeAllListeners(NOTIFY_EVENT);
		this.events.on("error", () => {});
		return this;
	}
}
