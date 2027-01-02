import { Logging } from "@/logs";
import type { Request, Response } from "express";
import { formatImapError } from "../helpers/error.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import { folderWatcher } from "./FolderWatcher";
import { imapEventHub } from "./ImapEventHub";
import type { ImapService } from "./ImapService";
import { ImapStreamEvent } from "./ImapStreamEvent";
import { messageSyncService } from "./MessageSyncService";
import { streamPresence } from "./StreamPresence";
import { announceSync } from "./SyncAnnouncer";
import { watchConfig } from "./watchConfig";

export { ImapStreamEvent };

const SYNC_DEBOUNCE_MS = 60;
const STREAM_RETRY_MS = 5_000;
const STREAM_FAILURE_RETRY_MS = 30_000;

export class ImapStreamService {
	/**
	 * GET /api/stream
	 * Server-Sent Events stream for real-time IMAP IDLE push notifications.
	 *
	 * Memory Leak Prevention:
	 * All event listeners attached to the underlying IMAP client are strictly
	 * unregistered when the HTTP request disconnects, and keep-alive timers are cleared.
	 */
	async streamEvents(req: Request, res: Response): Promise<void> {
		const userEmail = req.user?.email as string;
		const userMid =
			req.user?.uid || (req.user as { mid?: string } | undefined)?.mid;

		res.setHeader("Content-Type", "text/event-stream");
		res.setHeader("Cache-Control", "no-cache");
		res.setHeader("Connection", "keep-alive");
		res.setHeader("X-Accel-Buffering", "no");
		res.flushHeaders?.();
		// EventSource reconnect delay; the browser's default is about 3 s.
		res.write(`retry: ${STREAM_RETRY_MS}\n\n`);

		const sendEvent = (event: ImapStreamEvent | string, data: unknown) => {
			if (!res.writableEnded) {
				res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
			}
		};

		sendEvent(ImapStreamEvent.CONNECTED, {
			email: userEmail,
			time: new Date().toISOString(),
		});

		if (!userEmail || !userMid) {
			sendEvent(ImapStreamEvent.WARNING, { message: "Login required" });
			res.end();
			return;
		}

		// After a restart or idle eviction there is no live session yet:
		// connect from the stored account instead of leaving a dead stream.
		let imapService: ImapService;
		try {
			imapService = await getAuthenticatedImapService(userEmail, userMid);
		} catch (error) {
			sendEvent(ImapStreamEvent.WARNING, {
				message: `IMAP connection failed: ${formatImapError(error)}`,
				retry: true,
				retryAfterMs: STREAM_FAILURE_RETRY_MS,
			});
			// Back off: the mail server is unreachable or rejected the login,
			// so reconnecting every few seconds would only hammer it.
			res.write(`retry: ${STREAM_FAILURE_RETRY_MS}\n\n`);
			res.end();
			return;
		}
		if (res.writableEnded || req.destroyed) {
			return;
		}

		let closed = false;
		let queue: Promise<void> = Promise.resolve();
		const timers = new Map<string, NodeJS.Timeout>();
		const flagHints = new Map<string, Map<number, string[]>>();

		const syncFolder = async (path: string, signalledAt: number) => {
			const hints = flagHints.get(path);
			flagHints.delete(path);

			try {
				const delta = await messageSyncService.syncMailbox(
					imapService,
					Number(userMid),
					path,
					signalledAt,
				);
				await announceSync(
					{
						imap: imapService,
						email: userEmail,
						connectionId: Number(userMid),
						publish: sendEvent,
						isClosed: () => closed,
					},
					delta,
					hints,
				);
			} catch (error) {
				Logging.dev(
					`[ImapStreamService] Sync of ${path} failed: ${formatImapError(error)}`,
				);
				sendEvent(ImapStreamEvent.WARNING, {
					message: `Sync of ${path} failed: ${formatImapError(error)}`,
				});
			}
		};

		const scheduleSync = (path: string) => {
			if (timers.has(path)) {
				return;
			}
			const signalledAt = Date.now();
			timers.set(
				path,
				setTimeout(() => {
					timers.delete(path);
					queue = queue.then(() =>
						closed ? undefined : syncFolder(path, signalledAt),
					);
				}, SYNC_DEBOUNCE_MS),
			);
		};

		const onNewMsg = (data: {
			path: string;
			count: number;
			prevCount: number;
		}) => {
			// The sync reports new UIDs through messageSyncService.onArrivals,
			// which also drives the vacation responder.
			scheduleSync(data?.path || "INBOX");
		};
		const onExpunged = (data: { path: string }) => {
			scheduleSync(data?.path || "INBOX");
		};
		const onFlags = (data: {
			path: string;
			uid?: number;
			flags: Set<string>;
		}) => {
			const path = data?.path || "INBOX";
			if (data?.uid !== undefined) {
				const forPath = flagHints.get(path) ?? new Map<number, string[]>();
				forPath.set(data.uid, Array.from(data.flags ?? []));
				flagHints.set(path, forPath);
			}
			scheduleSync(path);
		};

		imapService.onNewMessage(onNewMsg);
		imapService.onMessageExpunged(onExpunged);
		imapService.onFlagsUpdated(onFlags);
		const unsubscribeHub = imapEventHub.subscribe(userEmail, (event, data) =>
			sendEvent(event, data),
		);
		const presence = streamPresence.open(Number(userMid));
		const releaseWatcher = folderWatcher.acquire(userEmail, Number(userMid));

		const heartbeat = setInterval(() => {
			if (res.writableEnded) {
				return;
			}
			res.write(": heartbeat\n\n", (error) => {
				if (!error) {
					presence.beat();
				}
			});
		}, watchConfig().heartbeatMs);

		let cleanedUp = false;
		const cleanup = () => {
			if (cleanedUp) return;
			cleanedUp = true;
			closed = true;

			clearInterval(heartbeat);
			for (const timer of timers.values()) {
				clearTimeout(timer);
			}
			timers.clear();
			unsubscribeHub();
			releaseWatcher();
			presence.close();

			// Unbind all listeners from imapService to prevent memory leaks
			imapService.offNewMessage(onNewMsg);
			imapService.offMessageExpunged(onExpunged);
			imapService.offFlagsUpdated(onFlags);
		};

		req.on("close", cleanup);
		res.on("close", cleanup);
		res.on("finish", cleanup);
	}
}

export const imapStreamService = new ImapStreamService();
