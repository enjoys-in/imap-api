import { Logging } from "@/logs";
import type { Request, Response } from "express";
import type { SearchObject } from "imapflow";
import { imapCache } from "../cache/ImapCacheService";
import {
	PART_ID_PATTERN,
	toClientAttachment,
} from "../helpers/attachment.helper";
import { cleanBigIntJson, enrichEmailList } from "../helpers/email.helper";
import { findTrashFolder } from "../helpers/folder.helper";
import {
	requireFolderParam,
	requireIdentity,
	resolveMailbox,
	resolveMessageScope,
	resolveTarget,
	settleMutation,
} from "../helpers/mailbox.helper";
import { type ResolvedMailbox, readText } from "../helpers/mailbox.resolver";
import { normalizeEmailBody } from "../helpers/mime.helper";
import { attachPreviews } from "../helpers/preview.helper";
import {
	sendAccepted,
	sendError,
	sendSuccess,
} from "../helpers/response.helper";
import { parseSearchQueryString } from "../helpers/search.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import { ImapJobProcessor } from "../jobs/ImapJobProcessor";
import { ImapJobType } from "../jobs/types";
import { streamAttachment } from "./AttachmentStreamService";
import type { EmailSummary, ImapService } from "./ImapService";
import { messageStorageService } from "./MessageStorageService";
import { messageSyncService } from "./MessageSyncService";

interface LoadEmailsQuery {
	folder?: string;
	folderId?: string;
	page?: string;
	offset?: string;
	limit?: string;
	source?: string;
	sort?: string;
	order?: string;
}

type SortKey = "ARRIVAL" | "DATE" | "FROM" | "SUBJECT" | "SIZE" | "TO";

const SORT_KEYS: Record<string, SortKey | undefined> = {
	date: "DATE",
	arrival: "ARRIVAL",
	from: "FROM",
	subject: "SUBJECT",
	size: "SIZE",
	to: "TO",
};

/** Messages sorted client-side: at most this many newest ones are considered. */
const CLIENT_SORT_WINDOW = 2000;

interface SortRequest {
	key: SortKey;
	reverse: boolean;
}

/** `sort`/`order` from a request; null for the default (newest first by date). */
function readSort(sort: unknown, order: unknown): SortRequest | null {
	const key = SORT_KEYS[String(sort ?? "date").toLowerCase()];
	if (!key) {
		throw new Error(
			"sort must be one of date, arrival, from, subject, size, to",
		);
	}
	const reverse = String(order ?? "desc").toLowerCase() !== "asc";
	return key === "DATE" && reverse ? null : { key, reverse };
}

/** RFC 5256 base subject, close enough for ordering. */
function sortSubject(subject: unknown): string {
	return String(subject ?? "")
		.replace(/^\s*((re|fwd?|aw|wg|sv|vs)(\[\d+\])?\s*:\s*)+/i, "")
		.trim()
		.toLowerCase();
}

function sortValue(message: EmailSummary, key: SortKey): string | number {
	switch (key) {
		case "ARRIVAL":
			return message.uid;
		case "DATE":
			return message.date ? new Date(message.date).getTime() || 0 : 0;
		case "SIZE":
			return Number(message.size) || 0;
		case "SUBJECT":
			return sortSubject(message.subject);
		case "FROM":
			return String(message.from ?? "").toLowerCase();
		case "TO":
			return String(message.to ?? "").toLowerCase();
	}
}

function sortClientSide(
	messages: EmailSummary[],
	sort: SortRequest,
): EmailSummary[] {
	const direction = sort.reverse ? -1 : 1;
	return [...messages].sort((a, b) => {
		const left = sortValue(a, sort.key);
		const right = sortValue(b, sort.key);
		const order =
			typeof left === "number" && typeof right === "number"
				? left - right
				: String(left).localeCompare(String(right));
		// Ties fall back to arrival order, as RFC 5256 does.
		return (order || a.uid - b.uid) * direction;
	});
}

async function withAttachments(
	imap: ImapService,
	mailbox: ResolvedMailbox,
	uids: number[],
	fileName?: string,
): Promise<number[]> {
	const mailboxId = Number(mailbox.id?.replace(/^fld-/, ""));
	const { stored, matching } = mailboxId
		? await messageStorageService.attachmentMatches(mailboxId, uids, fileName)
		: { stored: new Set<number>(), matching: new Set<number>() };
	const unknown = uids
		.filter((uid) => !stored.has(uid))
		.sort((a, b) => b - a)
		.slice(0, CLIENT_SORT_WINDOW);
	for (const message of await imap.fetchDetailedMessagesByUids(
		mailbox.path,
		unknown,
	)) {
		const matches = message.attachments.some(
			(attachment) =>
				!attachment.isInline &&
				(!fileName || attachment.fileName.toLowerCase().includes(fileName)),
		);
		if (matches) matching.add(message.uid);
	}
	return uids.filter((uid) => matching.has(uid));
}

const MAX_SEARCH_FOLDERS = 100;

interface SearchCriteria {
	query: SearchObject;
	hasAttachment: boolean;
	fileName?: string;
}

function readFolderPaths(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const paths = value
		.map((entry) => readText(entry))
		.filter(Boolean) as string[];
	return [...new Set(paths)].slice(0, MAX_SEARCH_FOLDERS);
}

function readSearchCriteria(raw: unknown): SearchCriteria {
	if (typeof raw === "string") {
		const parsed = parseSearchQueryString(raw);
		return {
			query: parsed.imapQuery,
			hasAttachment: Boolean(parsed.hasAttachment),
			fileName: parsed.fileName,
		};
	}
	if (raw && typeof raw === "object") {
		const input = raw as Record<string, unknown>;
		const query = portableSearch(input);
		return {
			query: Object.keys(query).length > 0 ? query : { all: true },
			hasAttachment: Boolean(input.hasAttachment),
			fileName: input.fileName
				? String(input.fileName).toLowerCase()
				: undefined,
		};
	}
	return { query: { text: String(raw) }, hasAttachment: false };
}

async function matchingUids(
	imap: ImapService,
	mailbox: ResolvedMailbox,
	criteria: SearchCriteria,
): Promise<number[]> {
	const candidates = await imap.searchMessages(
		mailbox.path,
		criteria.query,
		true,
	);
	if (!Array.isArray(candidates)) return [];
	return criteria.hasAttachment || criteria.fileName
		? withAttachments(imap, mailbox, candidates, criteria.fileName)
		: candidates;
}

export async function searchFolders(
	imap: ImapService,
	connectionId: number,
	paths: string[],
	criteria: SearchCriteria,
	limit: number,
	isAbandoned: () => boolean,
) {
	const emails: ReturnType<typeof enrichEmailList> = [];
	const folders: string[] = [];
	const failedFolders: string[] = [];
	let totalCount = 0;
	for (const path of paths) {
		if (isAbandoned()) break;
		try {
			const mailbox = await resolveMailbox(connectionId, path);
			const uids = await matchingUids(imap, mailbox, criteria);
			totalCount += uids.length;
			if (uids.length > 0) {
				const newest = [...uids].sort((a, b) => b - a).slice(0, limit);
				const messages = await imap.fetchDetailedMessagesByUids(
					mailbox.path,
					newest,
				);
				const listed = enrichEmailList(
					cleanBigIntJson(messages),
					mailbox.path,
					`acc-${connectionId}`,
					mailbox.id ?? undefined,
				).map((email) => ({ ...email, folder: path }));
				emails.push(...(await attachPreviews(imap, mailbox.path, listed)));
			}
			folders.push(path);
		} catch (error) {
			Logging.dev(`Search skipped ${path}: ${error}`);
			failedFolders.push(path);
		}
	}
	if (folders.length === 0 && failedFolders.length > 0) {
		throw new Error("None of the folders could be searched");
	}
	return { emails, totalCount, folders, failedFolders };
}

/** Fetch UIDs and return the summaries in exactly that order. */
async function fetchInOrder(
	imap: ImapService,
	path: string,
	uids: number[],
): Promise<EmailSummary[]> {
	const found = await imap.fetchDetailedMessagesByUids(path, uids);
	const byUid = new Map(found.map((message) => [message.uid, message]));
	return uids
		.map((uid) => byUid.get(uid))
		.filter((message): message is EmailSummary => Boolean(message));
}

/**
 * One page of a folder in a non-default order: server SORT when offered,
 * otherwise sorted here over the newest CLIENT_SORT_WINDOW messages.
 */
async function sortedPage(
	imap: ImapService,
	path: string,
	sort: SortRequest,
	offset: number,
	limit: number,
) {
	const serverOrder = await imap.serverSort(path, sort.key, sort.reverse);
	if (serverOrder) {
		const pageUids = serverOrder.slice(offset, offset + limit);
		return {
			emails: await fetchInOrder(imap, path, pageUids),
			totalCount: serverOrder.length,
			hasMore: offset + pageUids.length < serverOrder.length,
			sortSource: "server" as const,
			windowComplete: true,
		};
	}
	const window = await imap.selectMailbox(path, 0, CLIENT_SORT_WINDOW);
	const ordered = sortClientSide(window.emails, sort);
	return {
		emails: ordered.slice(offset, offset + limit),
		totalCount: window.totalCount,
		hasMore: offset + limit < ordered.length,
		uidNext: window.uidNext,
		uidValidity: window.uidValidity,
		sortSource: "client" as const,
		windowComplete: window.totalCount <= CLIENT_SORT_WINDOW,
	};
}

interface TransferRequestBody {
	target?: unknown;
}

interface AppendRequestBody {
	mailbox?: unknown;
	rawMessage?: string;
	flags?: string[];
}

interface CustomFlagsRequestBody {
	addFlags?: string[];
	removeFlags?: string[];
}

type FlagAction = (
	imap: ImapService,
	uids: number[],
	mailbox: string,
) => Promise<unknown>;

const BULK_FLAG_THRESHOLD = 100;

function readFlag(value: unknown): boolean {
	return value === true || value === "true" || value === "1";
}

/** Standard IMAP4rev1 SEARCH keys (RFC 3501 6.4.4) a client may send as an object. */
const PORTABLE_SEARCH_KEYS = new Set([
	"all",
	"seen",
	"answered",
	"flagged",
	"deleted",
	"draft",
	"new",
	"old",
	"recent",
	"from",
	"to",
	"cc",
	"bcc",
	"subject",
	"body",
	"text",
	"keyword",
	"unKeyword",
	"header",
	"since",
	"before",
	"on",
	"sentBefore",
	"sentOn",
	"sentSince",
	"larger",
	"smaller",
	"uid",
	"not",
	"or",
]);
const DATE_SEARCH_KEYS = new Set([
	"since",
	"before",
	"on",
	"sentBefore",
	"sentOn",
	"sentSince",
]);

/**
 * Keep only portable search keys (no Gmail-only gmraw/threadId/emailId, no
 * modseq unless the client asks for it on a CONDSTORE server) and turn
 * date strings into Dates, dropping invalid ones.
 */
function portableSearch(
	query: Record<string, unknown>,
	depth = 0,
): Record<string, unknown> {
	const clean: Record<string, unknown> = {};
	if (depth > 4) return clean;
	for (const [key, value] of Object.entries(query)) {
		if (
			!PORTABLE_SEARCH_KEYS.has(key) ||
			value === undefined ||
			value === null
		) {
			continue;
		}
		if (DATE_SEARCH_KEYS.has(key)) {
			const date = new Date(value as string);
			if (!Number.isNaN(date.getTime())) clean[key] = date;
		} else if (key === "not" && typeof value === "object") {
			clean.not = portableSearch(value as Record<string, unknown>, depth + 1);
		} else if (key === "or" && Array.isArray(value)) {
			clean.or = value
				.filter((part) => part && typeof part === "object")
				.map((part) =>
					portableSearch(part as Record<string, unknown>, depth + 1),
				);
		} else {
			clean[key] = value;
		}
	}
	return clean;
}

const FLAGGED = ["\\Flagged"];

const BULK_FLAG_JOBS: Record<string, ImapJobType | undefined> = {
	mark_all_as_read: ImapJobType.MARK_ALL_READ,
	mark_all_as_unread: ImapJobType.MARK_ALL_UNREAD,
};

const flagAdded: FlagAction = (imap, uids, mailbox) =>
	imap.setCustomFlags(uids, FLAGGED, mailbox);

const flagRemoved: FlagAction = (imap, uids, mailbox) =>
	imap.removeCustomFlags(uids, FLAGGED, mailbox);

const FLAG_ACTIONS: Record<string, FlagAction | undefined> = {
	mark_as_read: (imap, uids, mailbox) => imap.markAsRead(uids, mailbox),
	mark_as_unread: (imap, uids, mailbox) => imap.markAsUnread(uids, mailbox),
	flag: flagAdded,
	mark_as_flagged: flagAdded,
	unflag: flagRemoved,
	mark_as_unflagged: flagRemoved,
};

export class ImapEmailService {
	async loadEmails(req: Request, res: Response) {
		try {
			const query = req.query as LoadEmailsQuery;
			const limit = Math.max(1, Number(query.limit) || 50);
			const page = Math.max(1, Number(query.page) || 1);
			const offset =
				query.offset !== undefined && !query.page
					? Math.max(0, Number(query.offset) || 0)
					: (page - 1) * limit;

			const sort = readSort(query.sort, query.order);
			const { email, connectionId } = requireIdentity(req);
			const [imapService, mailbox] = await Promise.all([
				getAuthenticatedImapService(email, connectionId),
				resolveMailbox(connectionId, query.folder ?? query.folderId),
			]);
			const emails = sort
				? await sortedPage(imapService, mailbox.path, sort, offset, limit)
				: await messageSyncService.getPage(
						imapService,
						connectionId,
						mailbox.path,
						offset,
						limit,
						{ stored: query.source === "stored" },
					);
			const cleanObject = cleanBigIntJson(emails);
			const enrichedEmails = enrichEmailList(
				cleanObject.emails || [],
				mailbox.path,
				`acc-${connectionId}`,
				mailbox.id ?? undefined,
			);

			return sendSuccess(res, {
				...cleanObject,
				// A page asked for from storage stays free of IMAP round trips.
				emails:
					query.source === "stored"
						? enrichedEmails
						: await attachPreviews(imapService, mailbox.path, enrichedEmails),
			});
		} catch (error) {
			return sendError(res, error);
		}
	}

	async loadEmailBody(req: Request, res: Response) {
		try {
			const { email, connectionId } = requireIdentity(req);
			const mailbox = await resolveMailbox(
				connectionId,
				req.query?.folder ?? req.query?.folderId,
			);
			const rawUid = String(
				req.params?.uid || req.query?.uid || req.query?.messageId || "",
			);
			if (!rawUid) {
				throw new Error("UID or messageId is required");
			}
			const uid = rawUid.replace(/^msg-/, "");
			if (!/^\d+$/.test(uid)) {
				throw new Error("A numeric uid is required");
			}

			const cached = await imapCache.getEmailBody(email, mailbox.path, uid);
			if (cached) {
				return sendSuccess(res, cached);
			}

			const imapService = await getAuthenticatedImapService(
				email,
				connectionId,
			);
			const { summary, parsed, dmarcVerified } = await imapService.fetchMessage(
				mailbox.path,
				Number(uid),
			);
			const resultData = {
				...normalizeEmailBody(
					parsed,
					summary.attachments.map((attachment) =>
						toClientAttachment(attachment, mailbox.path, uid),
					),
				),
				dmarcVerified,
			};
			await imapCache.setEmailBody(email, mailbox.path, uid, resultData, 600);

			return sendSuccess(res, resultData);
		} catch (error) {
			return sendError(res, error);
		}
	}

	/**
	 * Retrieves unseen emails from the IMAP server.
	 */
	async loadUnseenEmails(req: Request, res: Response) {
		try {
			const userEmail = req.user?.email as string;
			const imapService = await getAuthenticatedImapService(userEmail);
			const emails = await imapService.listUnseenOnly();

			return sendSuccess(res, emails);
		} catch (error) {
			return sendError(res, error);
		}
	}

	/**
	 * Syncs emails in a mailbox.
	 */
	async syncEmails(req: Request, res: Response) {
		try {
			const userEmail = req.user?.email as string;
			const imapService = await getAuthenticatedImapService(userEmail);
			const query = (req.query?.folder as string) || "INBOX";

			const emails = await imapService.syncEmailsInMailbox(
				decodeURIComponent(query),
			);

			return sendSuccess(res, emails);
		} catch (error) {
			return sendError(res, error);
		}
	}

	/**
	 * DELETE /emails: move messages to the SPECIAL-USE \Trash folder, so they
	 * can be recovered. They are removed for good instead when
	 * `permanent=true`, when they already are in Trash, or when the account has
	 * no Trash folder; the response's `permanent` says which happened.
	 */
	async moveToTrash(req: Request, res: Response) {
		try {
			const deleteAll = req.query?.all === "true";
			const scope = await resolveMessageScope(req, {
				requireUids: !deleteAll,
			});
			const source = scope.mailbox.path;
			const trash = findTrashFolder(await scope.imap.listMailboxes());
			const permanent =
				readFlag(req.query?.permanent ?? req.body?.permanent) ||
				!trash ||
				trash.path === source;
			const destination = permanent ? null : (trash?.path ?? null);

			if (deleteAll) {
				const job = destination
					? ImapJobProcessor.dispatch(ImapJobType.MOVE_ALL_MESSAGES, {
							userEmail: scope.email,
							connectionId: scope.connectionId,
							fromMailbox: source,
							toMailbox: destination,
						})
					: ImapJobProcessor.dispatch(ImapJobType.DELETE_ALL_MESSAGES, {
							userEmail: scope.email,
							connectionId: scope.connectionId,
							mailbox: source,
						});
				return sendAccepted(
					res,
					destination
						? `Moving everything in ${source} to ${destination} as a background job`
						: "Delete-all dispatched as background job",
					{
						jobId: job.id,
						status: job.status,
						permanent: !destination,
						trash: destination,
					},
				);
			}

			if (destination) {
				await scope.imap.moveMessage(scope.uids, source, destination);
			} else {
				await scope.imap.deleteMessages(scope.uids, source);
			}
			const result = await settleMutation(scope, {
				reason: destination ? "move" : "delete",
				source: { path: source, removed: scope.uids },
				...(destination
					? { target: { path: destination, count: scope.uids.length } }
					: {}),
				refreshQuota: !destination,
			});
			return sendSuccess(res, {
				...result,
				permanent: !destination,
				trash: destination,
			});
		} catch (error) {
			return sendError(res, error);
		}
	}

	async handleFlagsOnMessages(req: Request, res: Response) {
		try {
			const action = String(req.query?.flag ?? "");
			const bulkJob = BULK_FLAG_JOBS[action];
			if (bulkJob) {
				requireFolderParam(req);
			}
			const scope = await resolveMessageScope(req, {
				requireUids: !bulkJob,
			});
			const { path } = scope.mailbox;

			if (bulkJob) {
				const job = ImapJobProcessor.dispatch(bulkJob, {
					userEmail: scope.email,
					connectionId: scope.connectionId,
					mailbox: path,
				});
				return sendAccepted(res, `${action} dispatched as background job`, {
					jobId: job.id,
					status: job.status,
				});
			}

			const apply = FLAG_ACTIONS[action];
			if (!apply) {
				throw new Error("Invalid Flag");
			}
			await apply(scope.imap, scope.uids, path);
			const result = await settleMutation(scope, {
				reason: "flags",
				source: { path, flagged: scope.uids },
			});
			return sendSuccess(res, result);
		} catch (error) {
			return sendError(res, error);
		}
	}

	async moveToFolder(req: Request, res: Response) {
		try {
			const moveAll = Boolean(req.query?.move_all);
			const scope = await resolveMessageScope(req, { requireUids: !moveAll });
			const target = await resolveTarget(
				scope.connectionId,
				(req.body as TransferRequestBody | undefined)?.target,
			);
			const source = scope.mailbox.path;
			if (target.path === source) {
				throw new Error("Source and target mailbox are the same");
			}

			if (moveAll && scope.uids.length === 0) {
				const job = ImapJobProcessor.dispatch(ImapJobType.MOVE_ALL_MESSAGES, {
					userEmail: scope.email,
					connectionId: scope.connectionId,
					fromMailbox: source,
					toMailbox: target.path,
				});
				return sendAccepted(res, "Move-all dispatched as background job", {
					jobId: job.id,
					status: job.status,
				});
			}

			await scope.imap.moveMessage(scope.uids, source, target.path);
			const result = await settleMutation(scope, {
				reason: "move",
				source: { path: source, removed: scope.uids },
				target: { path: target.path, count: scope.uids.length },
			});
			return sendSuccess(res, result);
		} catch (error) {
			return sendError(res, error);
		}
	}

	async copyToAnotherFolder(req: Request, res: Response) {
		try {
			const scope = await resolveMessageScope(req);
			const target = await resolveTarget(
				scope.connectionId,
				(req.body as TransferRequestBody | undefined)?.target,
			);
			if (target.path === scope.mailbox.path) {
				throw new Error("Source and target mailbox are the same");
			}

			await scope.imap.copyMailToOtherMailbox(
				scope.uids,
				target.path,
				scope.mailbox.path,
			);
			const result = await settleMutation(scope, {
				reason: "copy",
				target: { path: target.path, count: scope.uids.length },
				refreshQuota: true,
			});
			return sendSuccess(res, result);
		} catch (error) {
			return sendError(res, error);
		}
	}

	/**
	 * Searches emails using flexible IMAP search criteria, supporting query operators
	 * (from:, to:, subject:, body:, has:attachment, file:, is:unread, is:flagged, since:, before:)
	 * as well as direct fuzzy search across subject, user, preview, and attachments.
	 * Returns fully enriched email metadata objects matching the frontend schema.
	 */
	async searchEmails(req: Request, res: Response) {
		try {
			const { email, connectionId } = requireIdentity(req);
			const imapService = await getAuthenticatedImapService(
				email,
				connectionId,
			);
			const folderPaths = readFolderPaths(req.body?.folders);

			const rawQuery =
				req.body?.query !== undefined
					? req.body.query
					: req.body?.q !== undefined
						? req.body.q
						: req.query?.q !== undefined
							? req.query.q
							: req.query?.query;

			if (!rawQuery) {
				return sendSuccess(res, { emails: [], totalCount: 0, uids: [] });
			}

			const criteria = readSearchCriteria(rawQuery);
			const imapSearchQuery = criteria.query;
			const limit = Math.min(
				500,
				Math.max(
					1,
					Math.floor(Number(req.query?.limit || req.body?.limit) || 50),
				),
			);
			if (folderPaths.length > 0) {
				const found = await searchFolders(
					imapService,
					connectionId,
					folderPaths,
					criteria,
					limit,
					() => res.destroyed,
				);
				return res.destroyed ? undefined : sendSuccess(res, found);
			}
			const mailbox = await resolveMailbox(
				connectionId,
				req.body?.folder ??
					req.query?.folder ??
					req.body?.folderId ??
					req.query?.folderId,
			);
			const foundUids = await matchingUids(imapService, mailbox, criteria);

			if (!foundUids || !Array.isArray(foundUids) || foundUids.length === 0) {
				return sendSuccess(res, { emails: [], totalCount: 0, uids: [] });
			}

			const sort = readSort(
				req.query?.sort ?? req.body?.sort,
				req.query?.order ?? req.body?.order,
			);
			let rawMessages: EmailSummary[];
			let sortSource: "default" | "server" | "client" = "default";
			if (!sort) {
				// Newest first
				const targetUids = [...foundUids].sort((a, b) => b - a).slice(0, limit);
				rawMessages = await imapService.fetchDetailedMessagesByUids(
					mailbox.path,
					targetUids,
				);
			} else {
				const found = new Set(foundUids);
				const serverOrder = await imapService.serverSort(
					mailbox.path,
					sort.key,
					sort.reverse,
					imapSearchQuery,
				);
				if (serverOrder) {
					sortSource = "server";
					rawMessages = await fetchInOrder(
						imapService,
						mailbox.path,
						serverOrder.filter((uid) => found.has(uid)).slice(0, limit),
					);
				} else {
					sortSource = "client";
					const newest = [...foundUids]
						.sort((a, b) => b - a)
						.slice(0, CLIENT_SORT_WINDOW);
					rawMessages = sortClientSide(
						await imapService.fetchDetailedMessagesByUids(mailbox.path, newest),
						sort,
					).slice(0, limit);
				}
			}

			const enrichedEmails = await attachPreviews(
				imapService,
				mailbox.path,
				enrichEmailList(
					cleanBigIntJson(rawMessages),
					mailbox.path,
					`acc-${connectionId}`,
					mailbox.id ?? undefined,
				),
			);

			return sendSuccess(res, {
				emails: enrichedEmails,
				totalCount: foundUids.length,
				uids: foundUids,
				sortSource,
				...(sortSource === "client"
					? { windowComplete: foundUids.length <= CLIENT_SORT_WINDOW }
					: {}),
			});
		} catch (error) {
			return sendError(res, error);
		}
	}

	/**
	 * Fetches specific message headers.
	 */
	async fetchHeaders(req: Request, res: Response) {
		try {
			const { email, connectionId } = requireIdentity(req);
			const imapService = await getAuthenticatedImapService(
				email,
				connectionId,
			);
			const mailbox = await resolveMailbox(connectionId, req.query?.folder);
			const uid = String(req.query?.uid ?? "").replace(/^msg-/, "");
			if (!/^\d+$/.test(uid)) throw new Error("A numeric uid is required");

			const keysParam = req.query?.keys as string | undefined;
			const headerKeys = keysParam
				? keysParam.split(",").map((k) => k.trim())
				: undefined;

			const result = await imapService.fetchMessageHeaders(
				mailbox.path,
				uid,
				headerKeys,
			);
			return sendSuccess(res, result);
		} catch (error) {
			return sendError(res, error);
		}
	}

	/**
	 * Downloads a specific MIME attachment part as raw binary.
	 */
	async downloadAttachment(req: Request, res: Response) {
		try {
			const { email, connectionId } = requireIdentity(req);
			const mailbox = await resolveMailbox(
				connectionId,
				req.query?.folder ?? req.query?.folderId,
			);
			const uid = String(req.params?.uid ?? req.query?.uid ?? "").replace(
				/^msg-/,
				"",
			);
			const part = String(req.params?.part ?? req.query?.part ?? "");
			if (!/^\d+$/.test(uid)) {
				throw new Error("A numeric uid is required");
			}
			if (!PART_ID_PATTERN.test(part)) {
				throw new Error("A valid attachment part is required");
			}

			const imapService = await getAuthenticatedImapService(
				email,
				connectionId,
			);
			// Range-aware (206 for media seeking); see AttachmentStreamService.
			await streamAttachment(req, res, {
				client: imapService.getConnection(),
				path: mailbox.path,
				uid,
				part,
				account: String(connectionId),
			});
		} catch (error) {
			if (res.headersSent) {
				res.destroy();
				return;
			}
			return sendError(res, error);
		}
	}

	async appendMessage(req: Request, res: Response) {
		try {
			const scope = await resolveMessageScope(req, { requireUids: false });
			const { mailbox, rawMessage, flags } = (req.body ??
				{}) as AppendRequestBody;
			if (!readText(mailbox) || !rawMessage) {
				throw new Error("mailbox and rawMessage are required");
			}
			const target = await resolveTarget(scope.connectionId, mailbox);

			const appended = await scope.imap.appendMessage(
				target.path,
				rawMessage,
				flags,
			);
			const mutation = await settleMutation(scope, {
				reason: "append",
				target: { path: target.path, count: 1 },
				refreshQuota: true,
			});
			return sendSuccess(res, cleanBigIntJson({ ...appended, ...mutation }));
		} catch (error) {
			return sendError(res, error);
		}
	}

	async handleCustomFlags(req: Request, res: Response) {
		try {
			const scope = await resolveMessageScope(req);
			const { addFlags, removeFlags } = (req.body ??
				{}) as CustomFlagsRequestBody;
			const { path } = scope.mailbox;

			if (scope.uids.length > BULK_FLAG_THRESHOLD) {
				const job = ImapJobProcessor.dispatch(ImapJobType.BULK_FLAG_UPDATE, {
					userEmail: scope.email,
					connectionId: scope.connectionId,
					mailbox: path,
					uids: scope.uids,
					addFlags,
					removeFlags,
				});
				return sendAccepted(
					res,
					"Bulk flag update dispatched as background job",
					{ jobId: job.id, status: job.status },
				);
			}

			if (addFlags?.length) {
				await scope.imap.setCustomFlags(scope.uids, addFlags, path);
			}
			if (removeFlags?.length) {
				await scope.imap.removeCustomFlags(scope.uids, removeFlags, path);
			}
			const result = await settleMutation(scope, {
				reason: "flags",
				source: { path, flagged: scope.uids },
			});
			return sendSuccess(res, result);
		} catch (error) {
			return sendError(res, error);
		}
	}
}

export const imapEmailService = new ImapEmailService();
