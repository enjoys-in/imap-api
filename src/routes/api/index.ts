import { Router } from "express";

import ImapController from "@/handlers/controllers/imap.controller";
import { Validator } from "@/middlewares/validator.middleware";
import { validateMailboxOperation } from "@/utils/validators/Request.validator";

const router = Router();

router.post("/authenticate", ImapController.loginUser);
router.post("/validate", ImapController.validateNewUser);
router.post("/setup-stream", ImapController.setupStream);
router.get("/autodiscover", ImapController.autodiscover);
router.post("/autodiscover", ImapController.autodiscover);
router.get("/first-load", ImapController.onFirstLoad);
router.get("/relogin", ImapController.reLogin);
router.get("/user-profile", ImapController.userProfile);
router.post("/logout", ImapController.userLogout);
router.post("/test", ImapController.test);

router.get("/fetch-mailboxes", ImapController.loadMailboxes);
router.get("/fetch-emails", ImapController.loadEmails);
router.get("/fetch-email-body", ImapController.loadEmailBody);
router.get("/fetch-mailbox", ImapController.syncOnlySingleFolder);
router.get("/fetch-unseen", ImapController.loadUnseenEmails);

router.delete("/delete-email", ImapController.moveToTrash);

router.patch("/handle-flags", ImapController.handleFlagsOnMessages);
// router.delete('/delete-mailbox', ImapController.deleteMailbox)
// router.post('/create-mailbox', ImapController.createMailbox)
router.patch("/move-email", ImapController.moveToFolder);
router.patch("/copy-email", ImapController.copyToAnotherFolder);

router.patch(
	"/handle-mailbox-events",
	Validator.forFeature(validateMailboxOperation),
	ImapController.handleMailboxOperations,
);
router.get("/sync-all", ImapController.syncCompleteMailbox);

// ── New IMAP function endpoints ──
router.get("/search-emails", ImapController.searchEmails);
router.post("/search-emails", ImapController.searchEmails);
router.get("/fetch-headers", ImapController.fetchHeaders);
router.get("/message-source", ImapController.messageSource);
router.get("/download-attachment", ImapController.downloadAttachment);
router.get("/mailbox-tree", ImapController.mailboxTree);
router.post("/append-message", ImapController.appendMessage);
router.patch("/custom-flags", ImapController.handleCustomFlags);
router.get("/connection-status", ImapController.connectionStatus);

// ── Background Job endpoints ──
router.post("/dispatch-job", ImapController.dispatchJob);
router.get("/job-status", ImapController.getJobStatus);
router.get("/job-list", ImapController.listJobs);

// ── Capability Endpoints ──
router.get("/server-capabilities", ImapController.getServerCapabilities);
router.post("/check-capability", ImapController.checkCapability);
router.post("/refresh-capabilities", ImapController.refreshCapabilities);

// ── RESTful Aliases & Modern Spec Endpoints ──
router.get("/me", ImapController.userProfile);
router.get("/accounts", ImapController.listAccounts);
// Adding an account signs in to it, exactly like /validate.
router.post("/accounts", ImapController.validateNewUser);
router.post("/accounts/test", ImapController.testAccount);
router.post(
	"/calendar/use-account-smtp",
	ImapController.useAccountSmtpForCalendar,
);
router.patch("/accounts/:id", ImapController.updateAccount);
router.delete("/accounts/:id", ImapController.deleteAccount);
router.get("/preferences", ImapController.getPreferences);
router.patch("/preferences", ImapController.updatePreferences);

// ── Per-account settings (general, mail, rules) ──
router.get("/settings/:section", ImapController.getSettings);
router.patch("/settings/:section", ImapController.updateSettings);
router.put("/settings/:section", ImapController.updateSettings);
router.get("/mailboxes", ImapController.loadMailboxes);
router.get("/folders", ImapController.loadMailboxes);
router.post("/folders/:id/empty", ImapController.emptyFolder);
// Rights (read-only ACL) and annotations; gated on ACL / METADATA.
router.get("/folders/:id/rights", ImapController.folderRights);
// Open Graph card of a public web page, for the hover card on links in compose.
router.get("/link-preview", ImapController.linkPreview);
router.get("/folders/:id/metadata", ImapController.getFolderMetadata);
router.put("/folders/:id/metadata", ImapController.setFolderMetadata);
router.get("/metadata", ImapController.getServerMetadata);
router.put("/metadata", ImapController.setServerMetadata);
router.get("/emails", ImapController.loadEmails);
router.get("/emails/:uid/body", ImapController.loadEmailBody);
router.get("/emails/:uid/attachments/:part", ImapController.downloadAttachment);
router.delete("/emails", ImapController.moveToTrash);
router.delete("/emails/:uid", ImapController.moveToTrash);
router.post("/send-email", ImapController.sendEmail);
// ── Drafts ──
router.post("/drafts", ImapController.saveDraft);
router.put("/drafts/:uid", ImapController.updateDraft);
// ── Conversations (threads) ──
router.get("/threads", ImapController.listThreads);
router.get("/threads/:uid", ImapController.getThread);
router.get("/quota", ImapController.getQuota);
router.get("/stream", ImapController.streamEvents);

// ── Web Push (background new-mail notifications) ──
router.get("/push/public-key", ImapController.pushPublicKey);
router.post("/push/subscribe", ImapController.pushSubscribe);
router.post("/push/unsubscribe", ImapController.pushUnsubscribe);
router.post("/push/test", ImapController.pushTest);

// ── MCP access tokens (JWT login required; a token cannot create tokens) ──
router.post("/mcp-tokens", ImapController.mcpTokenCreate);
router.get("/mcp-tokens", ImapController.mcpTokenList);
router.delete("/mcp-tokens/:id", ImapController.mcpTokenRevoke);

// ── Automatic Replies / Vacation Responder (RFC 3834 / RFC 5230) ──
router.get("/automatic-replies", ImapController.getAutomaticReplies);
router.post("/automatic-replies", ImapController.updateAutomaticReplies);
router.put("/automatic-replies", ImapController.updateAutomaticReplies);
router.get(
	"/accounts/:accountId/automatic-replies",
	ImapController.getAutomaticReplies,
);
router.put(
	"/accounts/:accountId/automatic-replies",
	ImapController.updateAutomaticReplies,
);
router.post(
	"/accounts/:accountId/automatic-replies",
	ImapController.updateAutomaticReplies,
);

export default router;
