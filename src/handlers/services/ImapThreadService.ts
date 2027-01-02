import type { Request, Response } from "express";
import type { SearchObject } from "imapflow";
import { enrichEmailList } from "../helpers/email.helper";
import { findSentFolder } from "../helpers/folder.helper";
import { requireIdentity, resolveMailbox } from "../helpers/mailbox.helper";
import { sendError, sendSuccess } from "../helpers/response.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import {
	type ThreadSummary,
	byHeaders,
	byThreadId,
	byUidGroups,
	summarizeThread,
} from "../helpers/thread.helper";
import type { ImapService, ThreadMessage } from "./ImapService";

const DEFAULT_WINDOW = 500;
const MAX_WINDOW = 2000;
const MAX_CONVERSATION = 500;
const MAX_IDS_PER_ROUND = 15;
const SEARCH_ROUNDS = 3;

type ThreadSource = "native" | "server" | "headers";

interface ThreadListing {
	source: ThreadSource;
	threads: ThreadSummary[];
	windowComplete: boolean;
	scanned: number;
}

/** Short-lived memo of folder listings, keyed by the folder's change state. */
const listings = new Map<string, { at: number; value: ThreadListing }>();
const LISTING_TTL_MS = 15_000;
const LISTING_MAX = 200;

function remember(key: string, value: ThreadListing) {
	if (listings.size >= LISTING_MAX) {
		const oldest = listings.keys().next().value;
		if (oldest !== undefined) listings.delete(oldest);
	}
	listings.set(key, { at: Date.now(), value });
}

function intParam(value: unknown, fallback: number, min: number, max: number) {
	const parsed = Math.floor(Number(value));
	return Number.isFinite(parsed)
		? Math.min(max, Math.max(min, parsed))
		: fallback;
}

function boolParam(value: unknown, fallback: boolean): boolean {
	if (value === undefined || value === null || value === "") return fallback;
	return value === true || value === "true" || value === "1";
}

async function sentPath(
	imap: ImapService,
	except: string,
): Promise<string | null> {
	const sent = findSentFolder(await imap.listMailboxes());
	return sent && sent.path !== except ? sent.path : null;
}

/** Shape a conversation for clients, reusing the regular message format. */
function present(
	thread: ThreadSummary,
	accountId: string,
	withMessages: boolean,
) {
	const enriched = thread.messages.map((message) => ({
		...enrichEmailList([message], message.path, accountId)[0],
		folder: message.path,
		threadId: thread.threadId,
	}));
	const { messages: _raw, ...summary } = thread;
	return {
		...summary,
		latest: enriched[enriched.length - 1] ?? null,
		uids: thread.messages.map((message) => ({
			folder: message.path,
			uid: message.uid,
		})),
		...(withMessages ? { messages: enriched } : {}),
	};
}

function idSearch(ids: string[], root: string | null): SearchObject {
	const terms: SearchObject[] = [];
	for (const id of ids) {
		terms.push({ header: { "message-id": id } });
		terms.push({ header: { "in-reply-to": id } });
	}
	// References lists every ancestor, so the root finds all well-formed replies.
	if (root) terms.push({ header: { references: root } });
	return terms.length === 1 ? terms[0] : { or: terms };
}

export class ImapThreadService {
	/**
	 * Conversations of a folder, newest activity first. Threads the newest
	 * `window` messages; `includeSent` folds in your replies from Sent.
	 */
	async listThreads(req: Request, res: Response) {
		try {
			const { email, connectionId } = requireIdentity(req);
			const query = req.query as Record<string, unknown>;
			const page = intParam(query.page, 1, 1, 10_000);
			const limit = intParam(query.limit, 25, 1, 100);
			const window = intParam(query.window, DEFAULT_WINDOW, 50, MAX_WINDOW);
			const includeSent = boolParam(query.includeSent, false);
			const unreadOnly = boolParam(query.unread, false);

			const [imap, mailbox] = await Promise.all([
				getAuthenticatedImapService(email, connectionId),
				resolveMailbox(connectionId, query.folder ?? query.folderId),
			]);

			const listing = await this.folderThreads(
				imap,
				connectionId,
				mailbox.path,
				window,
				includeSent,
			);
			const accountId = `acc-${connectionId}`;
			const matching = unreadOnly
				? listing.threads.filter((thread) => thread.unreadCount > 0)
				: listing.threads;
			const start = (page - 1) * limit;

			return sendSuccess(res, {
				folder: mailbox.path,
				source: listing.source,
				totalThreads: matching.length,
				scannedMessages: listing.scanned,
				windowComplete: listing.windowComplete,
				page,
				limit,
				hasMore: start + limit < matching.length,
				threads: matching
					.slice(start, start + limit)
					.map((thread) => present(thread, accountId, false)),
			});
		} catch (error) {
			return sendError(res, error);
		}
	}

	/**
	 * The whole conversation a message belongs to, oldest first, searched in
	 * its folder and (by default) in Sent.
	 */
	async getThread(req: Request, res: Response) {
		try {
			const { email, connectionId } = requireIdentity(req);
			const query = req.query as Record<string, unknown>;
			const uid = Number(
				String(req.params?.uid ?? query.uid ?? "").replace(/^msg-/, ""),
			);
			if (!Number.isInteger(uid) || uid <= 0) {
				throw new Error("A numeric uid is required");
			}
			const includeSent = boolParam(query.includeSent, true);

			const [imap, mailbox] = await Promise.all([
				getAuthenticatedImapService(email, connectionId),
				resolveMailbox(connectionId, query.folder ?? query.folderId),
			]);

			const [target] = await imap.fetchThreadMessagesByUid(mailbox.path, [uid]);
			if (!target) {
				throw new Error(`Message ${uid} was not found in ${mailbox.path}`);
			}

			const folders = [mailbox.path];
			const sent = includeSent ? await sentPath(imap, mailbox.path) : null;
			if (sent) folders.push(sent);

			const messages = target.thread_id
				? await this.byNativeId(imap, folders, target)
				: await this.byHeaderSearch(imap, folders, target);

			const thread = summarizeThread(messages);
			return sendSuccess(res, {
				source: target.thread_id ? "native" : "headers",
				...present(thread, `acc-${connectionId}`, true),
			});
		} catch (error) {
			return sendError(res, error);
		}
	}

	private async folderThreads(
		imap: ImapService,
		connectionId: number,
		path: string,
		window: number,
		includeSent: boolean,
	): Promise<ThreadListing> {
		const sent = includeSent ? await sentPath(imap, path) : null;
		// A cheap STATUS decides whether the last listing is still current.
		const statuses = await imap.pathStatuses(sent ? [path, sent] : [path]);
		const status = statuses[0]?.status;
		const key = statuses.every((entry) => entry.status)
			? [
					connectionId,
					window,
					...statuses.map(({ path: folder, status: state }) =>
						[
							folder,
							state?.uidValidity,
							state?.uidNext,
							state?.messages,
							state?.unseen,
							state?.highestModseq,
						].join(":"),
					),
				].join("|")
			: null;
		const memo = key ? listings.get(key) : undefined;
		// With CONDSTORE the key changes on any flag change; otherwise keep it brief.
		if (
			memo &&
			(status?.highestModseq || Date.now() - memo.at < LISTING_TTL_MS)
		) {
			return memo.value;
		}

		const { messages, windowComplete } = await imap.fetchRecentThreadMessages(
			path,
			window,
		);

		let all = messages;
		if (sent) {
			const sentWindow = await imap.fetchRecentThreadMessages(sent, window);
			all = [...messages, ...sentWindow.messages];
		}

		let source: ThreadSource;
		let groups: ThreadMessage[][];
		if (all.length > 0 && all.every((message) => message.thread_id)) {
			source = "native";
			groups = byThreadId(all);
		} else {
			const uids = messages.map((message) => message.uid);
			const serverGroups =
				!sent && uids.length > 0
					? await imap.serverThreads(
							path,
							`${Math.min(...uids)}:${Math.max(...uids)}`,
						)
					: null;
			if (serverGroups) {
				source = "server";
				groups = byUidGroups(messages, serverGroups);
			} else {
				source = "headers";
				groups = byHeaders(all);
			}
		}

		const threads = groups
			// With Sent folded in, list only conversations that touch this folder.
			.filter((group) => group.some((message) => message.path === path))
			.map(summarizeThread)
			.sort((a, b) => (b.lastDate ?? "").localeCompare(a.lastDate ?? ""));

		const value = { source, threads, windowComplete, scanned: messages.length };
		if (key) remember(key, value);
		return value;
	}

	private async byNativeId(
		imap: ImapService,
		folders: string[],
		target: ThreadMessage,
	): Promise<ThreadMessage[]> {
		const found: ThreadMessage[] = [];
		for (const folder of folders) {
			const uids = await imap.searchUids(folder, {
				threadId: target.thread_id as string,
			});
			found.push(
				...(await imap.fetchThreadMessagesByUid(
					folder,
					uids.slice(-MAX_CONVERSATION),
				)),
			);
		}
		return found.length > 0 ? found : [target];
	}

	/**
	 * Portable conversation lookup with plain HEADER searches (RFC 3501):
	 * grow the set of known Message-IDs until no new message turns up.
	 */
	private async byHeaderSearch(
		imap: ImapService,
		folders: string[],
		target: ThreadMessage,
	): Promise<ThreadMessage[]> {
		const byKey = new Map<string, ThreadMessage>([
			[`${target.path}\u0000${target.uid}`, target],
		]);
		const searched = new Set<string>();
		const root =
			target.references[0] ?? target.in_reply_to ?? target.message_id ?? null;
		const known = new Set(
			[target.message_id, target.in_reply_to, ...target.references].filter(
				(id): id is string => Boolean(id),
			),
		);

		for (let round = 0; round < SEARCH_ROUNDS; round++) {
			const fresh = [...known]
				.filter((id) => !searched.has(id))
				.slice(0, MAX_IDS_PER_ROUND);
			if (fresh.length === 0) break;
			for (const id of fresh) searched.add(id);

			let grew = false;
			for (const folder of folders) {
				const uids = await imap.searchUids(
					folder,
					idSearch(fresh, round === 0 ? root : null),
				);
				const missing = uids.filter(
					(uid) => !byKey.has(`${folder}\u0000${uid}`),
				);
				if (missing.length === 0) continue;
				const fetched = await imap.fetchThreadMessagesByUid(
					folder,
					missing.slice(0, MAX_CONVERSATION),
				);
				for (const message of fetched) {
					byKey.set(`${folder}\u0000${message.uid}`, message);
					for (const id of [
						message.message_id,
						message.in_reply_to,
						...message.references,
					]) {
						if (id) known.add(id);
					}
					grew = true;
				}
			}
			if (!grew || byKey.size >= MAX_CONVERSATION) break;
		}
		return [...byKey.values()];
	}
}

export const imapThreadService = new ImapThreadService();
