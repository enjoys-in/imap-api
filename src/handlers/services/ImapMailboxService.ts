import { Logging } from "@/logs";
import type { Request, Response } from "express";
import type { ListResponse } from "imapflow";
import { imapCache } from "../cache/ImapCacheService";
import { cleanBigIntJson, enrichMailboxList } from "../helpers/email.helper";
import { formatImapError } from "../helpers/error.helper";
import {
	readFolderParam,
	requireFolderParam,
	requireIdentity,
	resolveMailbox,
} from "../helpers/mailbox.helper";
import {
	sendAccepted,
	sendError,
	sendExtensionError,
	sendSuccess,
} from "../helpers/response.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import { ImapJobProcessor } from "../jobs/ImapJobProcessor";
import { ImapJobType } from "../jobs/types";
import { imapEventHub } from "./ImapEventHub";
import { liveSession, withSharedRights } from "./ImapFolderExtensionsService";
import { folderResultKey } from "./ImapService";
import { ImapStreamEvent } from "./ImapStreamService";
import { mailboxStorageService } from "./MailboxStorageService";
import { messageSyncService } from "./MessageSyncService";
import { quotaService } from "./QuotaService";
import { readSpecialUse } from "./imapExtensions/createSpecialUse";
import { ImapExtensionError } from "./imapExtensions/errors";

export class ImapMailboxService {
	/**
	 * Retrieves all mailboxes.
	 * Cache-first strategy: checks memory/redis cache, then PostgreSQL database.
	 * Only queries the live IMAP server on first load or when ?sync=true is explicitly passed.
	 */
	async loadMailboxes(req: Request, res: Response) {
		try {
			const userEmail = req.user?.email as string;
			const userMid =
				req.user?.uid || (req.user as { mid?: string } | undefined)?.mid;
			if (!userMid) {
				throw new Error("Login required");
			}
			const accountId = `acc-${userMid}`;
			const forceSync =
				req.query?.sync === "true" || req.query?.force === "true";

			// 1. Check in-memory/redis cache (if not forcing sync)
			let enrichedMailboxes = !forceSync
				? await imapCache.getMailboxes(userEmail)
				: null;

			// 2. Check PostgreSQL database (instant sub-millisecond read)
			if (!enrichedMailboxes && userMid && !forceSync) {
				const stored = await mailboxStorageService.getMailboxes(
					Number(userMid),
				);
				if (stored.length > 0) {
					// Shared folders get their rights only from an already open session.
					enrichedMailboxes = await withSharedRights(
						liveSession(Number(userMid)),
						mailboxStorageService.formatMailboxesForClient(stored, accountId),
					);
					await imapCache.setMailboxes(userEmail, enrichedMailboxes, 60);
				}
			}

			// 3. Fallback to live IMAP server when DB is empty (first load) or when explicit sync is requested
			if (!enrichedMailboxes) {
				const imapService = await getAuthenticatedImapService(
					userEmail,
					userMid,
				);
				const rawMailboxes = (await imapService.syncFolders()) || [];

				const listed = userMid
					? mailboxStorageService.formatMailboxesForClient(
							await mailboxStorageService.saveMailboxes(
								Number(userMid),
								rawMailboxes,
							),
							accountId,
						)
					: enrichMailboxList(rawMailboxes, accountId);
				enrichedMailboxes = await withSharedRights(imapService, listed);

				await imapCache.setMailboxes(userEmail, enrichedMailboxes, 60);
			}

			return sendSuccess(res, enrichedMailboxes);
		} catch (error) {
			return sendError(res, error);
		}
	}

	/**
	 * Returns the mailbox hierarchy as a nested tree structure.
	 */
	async mailboxTree(req: Request, res: Response) {
		try {
			const userEmail = req.user?.email as string;
			const userMid =
				req.user?.uid || (req.user as { mid?: string } | undefined)?.mid;
			const imapService = await getAuthenticatedImapService(userEmail, userMid);
			const tree = await imapService.listMailboxTree();
			await withSharedRights(imapService, tree.folders ?? []);
			const cleanObject = cleanBigIntJson(tree);

			return sendSuccess(res, cleanObject);
		} catch (error) {
			return sendError(res, error);
		}
	}

	/**
	 * Syncs only a single folder metadata and message list.
	 * Updates the folder count in the database.
	 */
	async syncOnlySingleFolder(req: Request, res: Response) {
		try {
			const userEmail = req.user?.email as string;
			const userMid =
				req.user?.uid || (req.user as { mid?: string } | undefined)?.mid;
			const imapService = await getAuthenticatedImapService(userEmail, userMid);
			const folder = (req.query?.folder as string) || "INBOX";
			const decodedFolder = decodeURIComponent(folder);

			const result = await imapService.synceSingleFolder(decodedFolder);

			if (userMid && result) {
				await mailboxStorageService.updateMailboxCounts(
					Number(userMid),
					decodedFolder,
					{
						total_count: result.totalCount,
						unseen_count: result.unreadCount,
						uid_next: result.uidNext,
						uid_validity: result.uidValidity,
						highest_modseq: result.highestModseq,
					},
				);
			}

			// Invalidate memory cache since folder state changed
			await imapCache.invalidateMailboxes(userEmail);

			return sendSuccess(res, result);
		} catch (error) {
			return sendError(res, error);
		}
	}

	/**
	 * Runs a global sync across all mailboxes for the current user.
	 * Updates both folders and storage quota in PostgreSQL.
	 */
	private async syncAllFolders(
		imapService: Awaited<ReturnType<typeof getAuthenticatedImapService>>,
		userEmail: string,
		connectionId: number,
		folders: ListResponse[],
		deep = false,
	) {
		const messages: Record<string, unknown> = {};
		let added = 0;
		imapEventHub.publish(userEmail, ImapStreamEvent.SYNC_START, {
			folders: folders.length,
		});

		for (const [index, folder] of folders.entries()) {
			if (!imapService.isSelectable(folder)) {
				messages[folderResultKey(messages, folder)] = {
					info: folder,
					totalCount: 0,
					uidNext: null,
					unreadCount: 0,
					emails: [],
					hasMore: false,
				};
				continue;
			}

			const delta = await messageSyncService.syncMailbox(
				imapService,
				connectionId,
				folder.path,
				false,
				{ deep },
			);
			const emails = await messageSyncService.readStored(
				connectionId,
				folder.path,
				0,
				50,
			);
			added += delta.added.length;
			messages[folderResultKey(messages, folder)] = {
				info: folder,
				totalCount: delta.totalCount,
				uidNext: delta.uidNext,
				unreadCount: delta.unseenCount,
				emails: emails.reverse(),
				hasMore: delta.totalCount > emails.length,
			};
			imapEventHub.publish(userEmail, ImapStreamEvent.SYNC_FOLDER, {
				path: folder.path,
				index: index + 1,
				total: folders.length,
				newCount: delta.added.length,
				storedCount: delta.stored,
				removedCount: delta.removed.length,
				totalCount: delta.totalCount,
				unreadCount: delta.unseenCount,
			});
		}

		return {
			payload: { email: userEmail, mailboxList: folders, messages },
			added,
		};
	}

	async syncCompleteMailbox(req: Request, res: Response) {
		const userEmail = req.user?.email as string;
		try {
			const userMid =
				req.user?.uid || (req.user as { mid?: string } | undefined)?.mid;
			if (!userMid) {
				throw new Error("Login required");
			}
			const connectionId = Number(userMid);
			const imapService = await getAuthenticatedImapService(userEmail, userMid);

			const folders = await imapService.listMailboxes();
			await mailboxStorageService.saveMailboxes(connectionId, folders);
			try {
				await quotaService.refresh(
					imapService,
					userEmail,
					connectionId,
					"INBOX",
				);
			} catch (err) {
				Logging.dev(
					`Quota sync skipped: ${err instanceof Error ? err.message : undefined}`,
				);
			}

			// ?deep=true (the manual refresh button) re-reads every stored
			// message's flags on servers without CONDSTORE.
			const deep = req.query?.deep === "true" || req.query?.deep === "1";
			const { payload, added } = await this.syncAllFolders(
				imapService,
				userEmail,
				connectionId,
				folders,
				deep,
			);

			await imapCache.invalidateMailboxes(userEmail);

			imapEventHub.publish(userEmail, ImapStreamEvent.SYNC_COMPLETE, {
				folders: folders.length,
				newMessages: added,
				mailboxes: mailboxStorageService.formatMailboxesForClient(
					await mailboxStorageService.getMailboxes(connectionId),
					`acc-${connectionId}`,
				),
				quota: await quotaService
					.overview(() => Promise.resolve(imapService), userEmail, connectionId)
					.catch(() => null),
			});

			return sendSuccess(res, payload);
		} catch (error) {
			imapEventHub.publish(userEmail, ImapStreamEvent.WARNING, {
				message: formatImapError(error),
			});
			return sendError(res, error);
		}
	}

	/**
	 * Handles mailbox folder lifecycle operations:
	 * create, rename, delete, subscribe, unsubscribe, status, quota.
	 */
	async handleMailboxOperations(req: Request, res: Response) {
		try {
			const userEmail = req.user?.email as string;
			const userMid =
				req.user?.uid || (req.user as { mid?: string } | undefined)?.mid;
			const imapService = await getAuthenticatedImapService(userEmail, userMid);

			// The folder list is served from the database first, so a structural
			// change must be written there too, not only dropped from the cache.
			const refreshFolders = async () => {
				await imapCache.invalidateMailboxes(userEmail);
				if (userMid) {
					const boxes = await imapService.listMailboxes();
					await mailboxStorageService.saveMailboxes(Number(userMid), boxes);
				}
			};

			const type = req.query?.type as
				| "create"
				| "rename"
				| "delete"
				| "subscribe"
				| "unsubscribe"
				| "status"
				| "quota";

			const body = req.body as {
				mailbox: string;
				targetMailbox: string | undefined;
				parent?: string;
				name?: string;
				specialUse?: string;
			};
			const childPath = async (parent: string, name: string) => {
				const rows = await mailboxStorageService.getMailboxes(Number(userMid));
				const row = rows.find((entry) => entry.path === parent);
				return `${parent}${row?.delimiter || "/"}${name}`;
			};
			const renamedPath = async (path: string, name: string) => {
				const rows = await mailboxStorageService.getMailboxes(Number(userMid));
				const delimiter =
					rows.find((entry) => entry.path === path)?.delimiter || "/";
				const cut = path.lastIndexOf(delimiter);
				return cut < 0 ? name : `${path.slice(0, cut)}${delimiter}${name}`;
			};

			let result: unknown = null;

			switch (type) {
				case "create":
					result = await imapService.createMailbox(
						body.parent && body.name
							? await childPath(body.parent, body.name)
							: body.mailbox,
						readSpecialUse(body.specialUse),
					);
					await refreshFolders();
					break;
				case "rename":
					if (!body.targetMailbox) {
						throw new Error("Folder is required");
					}
					result = await imapService.renameMailbox(
						body.mailbox,
						body.name
							? await renamedPath(body.mailbox, body.name)
							: body.targetMailbox,
					);
					await refreshFolders();
					break;
				case "delete":
					result = await imapService.deleteMailbox(body.mailbox);
					await refreshFolders();
					break;
				case "subscribe":
					result = await imapService.subscribeMailbox(body.mailbox);
					await refreshFolders();
					break;
				case "unsubscribe":
					result = await imapService.unsubscribeMailbox(body.mailbox);
					await refreshFolders();
					break;
				case "status":
					result = await imapService.getMailboxStatus(body.mailbox);
					break;
				case "quota":
					result = await imapService.getQuota(body.mailbox);
					break;
				default:
					throw new Error("Invalid Flag");
			}

			return sendSuccess(res, result);
		} catch (error) {
			// Only errors of the new extensions carry their own status here.
			return error instanceof ImapExtensionError
				? sendExtensionError(res, error)
				: sendError(res, error);
		}
	}

	async emptyFolder(req: Request, res: Response) {
		try {
			const { email, connectionId } = requireIdentity(req);
			await getAuthenticatedImapService(email, connectionId);
			requireFolderParam(req);
			const { path } = await resolveMailbox(connectionId, readFolderParam(req));

			const job = ImapJobProcessor.dispatch(ImapJobType.DELETE_ALL_MESSAGES, {
				userEmail: email,
				connectionId,
				mailbox: path,
			});

			return sendAccepted(res, `Dispatched empty folder for ${path}`, {
				jobId: job.id,
				status: job.status,
				folder: path,
			});
		} catch (error) {
			return sendError(res, error);
		}
	}

	/**
	 * Returns mailbox storage quota breakdown.
	 * Cache-first strategy: checks memory/redis cache, then PostgreSQL database.
	 * Only queries IMAP when ?sync=true is provided or on first query.
	 */
	async getQuota(req: Request, res: Response) {
		try {
			const { email, connectionId } = requireIdentity(req);
			const forceSync =
				req.query?.sync === "true" || req.query?.force === "true";
			const { path: mailbox } = await resolveMailbox(
				connectionId,
				req.query?.mailbox ?? req.query?.folder,
			);

			const quota = await quotaService.getMailboxQuota(
				() => getAuthenticatedImapService(email, connectionId),
				email,
				connectionId,
				mailbox,
				forceSync,
			);

			return sendSuccess(res, quota);
		} catch (error) {
			return sendError(res, error);
		}
	}
}

export const imapMailboxService = new ImapMailboxService();
