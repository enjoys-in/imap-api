import { __CONFIG__ } from "@/app/config";
import { Logging } from "@/logs";
import utils from "@/utils";
import { MiscellaneousHelper } from "@/utils/helpers/misc";
import { Security } from "@/utils/helpers/security";
import type { ImapRequestBody } from "@/utils/interfaces/imap.interface";
import { AppRoles } from "@/utils/interfaces/user.interface";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { createTransport } from "nodemailer";
import { RateLimiterMemory } from "rate-limiter-flexible";
import { imapCache } from "../cache/ImapCacheService";
import { ImapFactory } from "../factory/ImapFactory";
import { autodiscoverConfig } from "../helpers/autodiscover.helper";
import { enrichEmailList, enrichMailboxList } from "../helpers/email.helper";
import { formatImapError } from "../helpers/error.helper";
import { resolveSetupServers } from "../helpers/setupServers.helper";
import { sendError, sendSuccess } from "../helpers/response.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import imapBaseService from "./imapBaseService";
import { mailboxStorageService } from "./MailboxStorageService";
import { quotaService } from "./QuotaService";
import { activeAccounts } from "./activeAccounts";

const securityService = new Security();

/** Login attempts, counted per account and per address. Kept per process. */
const loginByAccount = new RateLimiterMemory({
  keyPrefix: "login-acct",
  points: 5,
  duration: 15 * 60,
});
const loginByAddress = new RateLimiterMemory({
  keyPrefix: "login-ip",
  points: 30,
  duration: 15 * 60,
});

const sha256 = (value: string) => createHash("sha256").update(value).digest();

/** Constant-time comparison that does not leak the stored password's length. */
function samePassword(stored: string, typed: string): boolean {
  return timingSafeEqual(sha256(stored), sha256(typed));
}

function escapeXml(value: unknown): string {
  return String(value ?? "").replace(/[<>&'"]/g, (char) => {
    const entities: Record<string, string> = {
      "<": "&lt;",
      ">": "&gt;",
      "&": "&amp;",
      "'": "&apos;",
      '"': "&quot;",
    };
    return entities[char] ?? char;
  });
}

async function quotaOverviewSafe(email: string, connectionId: number) {
  try {
    return await quotaService.overview(
      () => getAuthenticatedImapService(email, connectionId),
      email,
      connectionId,
    );
  } catch (error: any) {
    Logging.dev(`Quota overview skipped: ${error?.message}`);
    return null;
  }
}

async function clientMailboxes(
  connectionId: number | undefined,
  raw: any[] | null | undefined,
) {
  const accountId = `acc-${connectionId}`;
  const stored = connectionId
    ? await mailboxStorageService.getMailboxes(connectionId)
    : [];
  return stored.length > 0
    ? mailboxStorageService.formatMailboxesForClient(stored, accountId)
    : enrichMailboxList(raw, accountId);
}

function safeDecryptPassword(rawPassword?: string): string {
  if (!rawPassword) return "";
  try {
    const decrypted = securityService
      .EncryptDecryptData(rawPassword, __CONFIG__.SECRETS.APP_SECRET)
      .DecryptFromString();
    return decrypted || rawPassword;
  } catch {
    return rawPassword;
  }
}

/**
 * An account row is found by login name alone. Before anyone may point an
 * existing account at a *different* server (where they might accept any
 * password), they must prove they know the account's password, or they
 * would take over its id, tokens, settings and stored mail.
 */
async function assertMayClaimAccount(config: ImapRequestBody): Promise<void> {
  const existing = await imapBaseService.getUserEmail(config.imap_username);
  if (!existing) {
    return;
  }
  const sameServer =
    String(existing.imap_host).toLowerCase() ===
      String(config.imap_host).toLowerCase() &&
    Number(existing.imap_port) === Number(config.imap_port);
  if (sameServer) {
    // setup authenticates against this same server, which proves the password.
    return;
  }
  const proven =
    samePassword(existing.imap_password, config.imap_password) ||
    (await imapBaseService.verifyImapPassword(existing, config.imap_password));
  if (!proven) {
    throw new Error(
      "This email is already registered with a different mail server. Sign in with its current password to change servers.",
    );
  }
}

export class ImapAuthService {
  /**
   * Logs in an existing user using IMAP credentials.
   */
  async loginUser(
    req: Request<
      {},
      {},
      Pick<ImapRequestBody, "imap_username" | "imap_password">
    >,
    res: Response,
  ) {
    try {
      const username =
        typeof req.body?.imap_username === "string"
          ? req.body.imap_username.trim()
          : "";
      const typedPassword =
        typeof req.body?.imap_password === "string"
          ? safeDecryptPassword(req.body.imap_password)
          : "";
      if (!username || !typedPassword) {
        return sendError(
          res,
          "Email and password are required",
          "Not Authenticated",
          400,
        );
      }
      const domain = MiscellaneousHelper.getOnlyDomainFromEmail(username);

      // No domain gate here: login only succeeds for an account that already
      // passed setup, and setup has no such check, so a gate here only ever locked
      // out mailboxes that were set up successfully (e.g. on AirSend-hosted domains).

      // Take the attempt before checking, so parallel guesses cannot all slip
      // past the limit; a successful login gives the account point back.
      const accountKey = username.toLowerCase();
      try {
        await Promise.all([
          loginByAccount.consume(accountKey),
          loginByAddress.consume(req.ip ?? "unknown"),
        ]);
      } catch {
        return sendError(
          res,
          "Too many failed attempts. Wait 15 minutes and try again.",
          "Too Many Requests",
          429,
        );
      }

      const isUser = await imapBaseService.getUserEmail(username);
      // Compare even when there is no account, so timing does not reveal which emails exist.
      let passwordOk = samePassword(
        isUser?.imap_password ?? "\u0000none",
        typedPassword,
      );
      if (!isUser) {
        return sendError(res, "Not Authenticated", "Not Authenticated", 401);
      }
      if (imapBaseService.isOAuthAccount(isUser)) {
        const provider =
          isUser.oauth_provider === "microsoft" ? "Microsoft" : "Google";
        return sendError(
          res,
          `This account signs in with ${provider}. Use "Sign in with ${provider}" instead of a password.`,
          "Use OAuth sign-in",
          400,
        );
      }

      if (!passwordOk) {
        // The password may have been changed on the mail server since it was
        // stored: accept it only if the server itself accepts it.
        passwordOk = await imapBaseService.verifyImapPassword(
          isUser,
          typedPassword,
        );
        if (passwordOk) {
          const sharedSmtpPassword =
            isUser.smtp_password === isUser.imap_password;
          await imapBaseService.upsertUser({
            imap_username: isUser.imap_username,
            imap_password: typedPassword,
            ...(sharedSmtpPassword ? { smtp_password: typedPassword } : {}),
          });
          ImapFactory.removeInstance(isUser.id);
          await imapCache.invalidateUser(username);
          const refreshed = await imapBaseService.getUserEmail(username);
          if (refreshed) {
            Object.assign(isUser, {
              imap_password: refreshed.imap_password,
              smtp_password: refreshed.smtp_password,
            });
          }
        }
      }
      if (!passwordOk) {
        return sendError(res, "Not Authenticated", "Not Authenticated", 401);
      }
      await loginByAccount.delete(accountKey);
      await activeAccounts.markActive(isUser.id);

      const config = imapBaseService.configDTO(isUser) as ImapRequestBody;
      const userMailboxes = await imapBaseService.loginUser(config, isUser.id);

      const enrichedMailboxes = await clientMailboxes(isUser.id, userMailboxes);

      // Cache folder list with 30s TTL
      await imapCache.setMailboxes(username, enrichedMailboxes, 30);

      const quota = await quotaOverviewSafe(username, isUser.id);

      const signJWT = utils.signJWT(
        {
          display_name: isUser.display_name,
          mid: isUser.id,
          email: username,
          domain_name: domain,
          role: AppRoles.USER,
        },
        `${isUser.id}`,
        "60d",
      );

      res.cookie("access_token", signJWT, {
        httpOnly: true,
        secure: __CONFIG__.APP.APP_ENV === "PROD",
        sameSite: __CONFIG__.APP.APP_ENV === "PROD" ? "none" : "strict",
        maxAge: 60 * 24 * 60 * 60 * 1000,
        expires: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
      });

      return sendSuccess(
        res,
        {
          user: {
            mid: isUser.id,
            email: username,
            display_name: isUser.display_name,
            domain_name: domain,
            role: AppRoles.USER,
          },
          mailboxes: enrichedMailboxes,
          quota,
          token: signJWT,
        },
        "Authenticated",
      );
    } catch (error) {
      return sendError(res, error);
    }
  }

  /**
   * Validates and provisions a new user connection.
   * If ?stream=true query is provided, delegates to setupStream for real-time progress logging.
   */
  async validateNewUser(req: Request<{}, {}, ImapRequestBody>, res: Response) {
    if (
      req.query?.stream === "true" ||
      req.headers.accept?.includes("text/event-stream")
    ) {
      return this.setupStream(req, res);
    }

    try {
      const skipSMTP = req.query?.skipSMTP;

      const user = req.body.uses_same_credentials
        ? req.body.imap_username
        : req.body.smtp_username;
      const pass = req.body.uses_same_credentials
        ? req.body.imap_password
        : req.body.smtp_password;

      const imapPass = safeDecryptPassword(req.body.imap_password);
      const smtpPass = safeDecryptPassword(pass);

      const requested: ImapRequestBody = imapBaseService.withSmtpDefaults({
        ...req.body,
        imap_password: imapPass,
        smtp_password: smtpPass,
        smtp_username: user || req.body.imap_username,
      });

      const { config, keepStoredSmtp } = await resolveSetupServers(requested, {
        skipSmtp: skipSMTP === "1",
        smtpProvided: Boolean(req.body.smtp_host),
      });
      await assertMayClaimAccount(config);

      // Evict any existing instance so new credentials take effect immediately
      ImapFactory.removeInstance(config.imap_username);
      await imapCache.invalidateUser(config.imap_username);

      const { imap_configured, smtp_configured, data } =
        await imapBaseService.setupUser(config, skipSMTP as string | undefined);

      // Upsert user in database (inserts new or updates existing record with new body credentials)
      const isUser = await imapBaseService.upsertUser({
        ...config,
        imap_configured,
        smtp_configured,
      }, { keepStoredSmtp });

      if (isUser?.id) {
        ImapFactory.getOrCreate(config.imap_username, config, isUser.id);
        await activeAccounts.markActive(isUser.id);
      }

      if (isUser?.id && data) {
        await mailboxStorageService.saveMailboxes(isUser.id, data);
      }

      const enrichedMailboxes = await clientMailboxes(isUser?.id, data);
      await imapCache.setMailboxes(config.imap_username, enrichedMailboxes, 30);

      const quota = await quotaOverviewSafe(config.imap_username, isUser.id);

      const domain = MiscellaneousHelper.getOnlyDomainFromEmail(
        req.body.imap_username,
      );
      const signJWT = utils.signJWT(
        {
          mid: isUser.id,
          email: req.body.imap_username,
          display_name:
            isUser.display_name || req.body.imap_username.split("@")[0],
          domain_name: domain,
          role: AppRoles.USER,
        },
        `${isUser.id}`,
        "60d",
      );

      res.cookie("access_token", signJWT, {
        httpOnly: true,
        secure: __CONFIG__.APP.APP_ENV === "PROD",
        sameSite: __CONFIG__.APP.APP_ENV === "PROD" ? "none" : "strict",
        maxAge: 60 * 24 * 60 * 60 * 1000,
        expires: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
      });

      return sendSuccess(
        res,
        {
          user: {
            mid: isUser.id,
            email: req.body.imap_username,
            display_name:
              isUser.display_name || req.body.imap_username.split("@")[0],
            domain_name: domain,
            role: AppRoles.USER,
          },
          mailboxes: enrichedMailboxes,
          quota,
          token: signJWT,
        },
        "Authenticated",
      );
    } catch (error) {
      return sendError(res, error);
    }
  }

  /**
   * Real-time Server-Sent Events stream for first-time account setup.
   * Progressively executes and emits live logs:
   *   - [init] Configuration validation
   *   - [imap_connect] IMAP TLS handshake & authentication
   *   - [smtp_verify] Outbound SMTP transport verification
   *   - [mailbox_sync] Mailbox hierarchy discovery & folder synchronization
   *   - [email_fetch] First-time email pre-fetch (warming INBOX cache)
   *   - [provision_account] Provisioning account and generating session token
   *   - [complete] Success payload with user, token, and mailboxes
   */
  async setupStream(req: Request<{}, {}, ImapRequestBody>, res: Response) {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const sendLog = (
      step: string,
      status: "running" | "success" | "warning" | "error",
      message: string,
      progress: number,
      extra?: Record<string, any>,
    ) => {
      if (!res.writableEnded) {
        const payload = {
          step,
          status,
          message,
          progress,
          timestamp: new Date().toISOString(),
          ...extra,
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    try {
      sendLog("init", "running", "Validating configuration parameters...", 5);

      const user = req.body.uses_same_credentials
        ? req.body.imap_username
        : req.body.smtp_username;
      const pass = req.body.uses_same_credentials
        ? req.body.imap_password
        : req.body.smtp_password;

      const imapPass = safeDecryptPassword(req.body.imap_password);
      const smtpPass = safeDecryptPassword(pass);

      const requested: ImapRequestBody = imapBaseService.withSmtpDefaults({
        ...req.body,
        imap_password: imapPass,
        smtp_username: user || req.body.imap_username,
        smtp_password: smtpPass,
      });

      if (!requested.imap_host || !requested.imap_username || !requested.imap_password) {
        sendLog(
          "init",
          "error",
          "Missing required IMAP connection parameters.",
          5,
        );
        res.end();
        return;
      }

      let config: ImapRequestBody;
      let keepStoredSmtp: boolean;
      try {
        ({ config, keepStoredSmtp } = await resolveSetupServers(requested, {
          skipSmtp: req.query?.skipSMTP === "1",
          smtpProvided: Boolean(req.body.smtp_host),
        }));
        await assertMayClaimAccount(config);
      } catch (claimErr: any) {
        sendLog("init", "error", claimErr.message, 5);
        res.end();
        return;
      }

      // Evict any previous in-memory instance so new credentials take effect immediately
      ImapFactory.removeInstance(config.imap_username);
      await imapCache.invalidateUser(config.imap_username);

      // ── Stage 1: Authenticate IMAP Connection ──
      sendLog(
        "imap_connect",
        "running",
        `Connecting to IMAP server ${config.imap_host}:${config.imap_port} (SSL: ${Boolean(config.imap_secure)})...`,
        15,
      );

      const imap = ImapFactory.getOrCreate(config.imap_username, config);
      try {
        if (!imap.isConnected()) {
          await imap.authenticate();
        }
        sendLog(
          "imap_connect",
          "success",
          `IMAP connection authenticated successfully for ${config.imap_username}!`,
          30,
        );
      } catch (imapErr: any) {
        sendLog(
          "imap_connect",
          "error",
          `IMAP authentication failed: ${formatImapError(imapErr)}`,
          30,
        );
        res.end();
        return;
      }

      // ── Stage 2: Verifying Outbound SMTP Transport ──
      sendLog(
        "smtp_verify",
        "running",
        `Verifying SMTP outbound server ${config.smtp_host}:${config.smtp_port}...`,
        45,
      );

      let smtpConfigured = false;
      const skipSMTP = req.query?.skipSMTP === "1";
      if (!skipSMTP && config.smtp_host) {
        try {
          const transport = createTransport({
            host: config.smtp_host,
            port: Number(config.smtp_port) || 587,
            secure: Boolean(config.smtp_secure),
            auth: {
              user: config.smtp_username,
              pass: config.smtp_password,
            },
            connectionTimeout: 10000,
          });
          const verified = await transport.verify();
          if (verified) {
            smtpConfigured = true;
            sendLog(
              "smtp_verify",
              "success",
              `SMTP handshake verified successfully on ${config.smtp_host}:${config.smtp_port}!`,
              60,
            );
          } else {
            sendLog(
              "smtp_verify",
              "warning",
              "SMTP server responded without full handshake. Continuing with IMAP...",
              60,
            );
          }
        } catch (smtpErr: any) {
          if (skipSMTP) {
            sendLog(
              "smtp_verify",
              "warning",
              `SMTP check skipped with notice: ${smtpErr.message}`,
              60,
            );
          } else {
            sendLog(
              "smtp_verify",
              "error",
              `SMTP handshake failed: ${smtpErr.message}`,
              60,
            );
            res.end();
            return;
          }
        }
      } else {
        sendLog(
          "smtp_verify",
          "warning",
          "SMTP check skipped as requested.",
          60,
        );
      }

      // ── Stage 3: Discovering Mailbox Hierarchy & Folder Synchronization ──
      sendLog(
        "mailbox_sync",
        "running",
        "Discovering mailbox folders and synchronizing counts...",
        70,
      );

      let rawMailboxes: Awaited<ReturnType<typeof imap.syncFolders>>;
      try {
        rawMailboxes = await imap.syncFolders();
      } catch (syncErr: any) {
        sendLog(
          "mailbox_sync",
          "error",
          `Mailbox sync failed: ${formatImapError(syncErr)}`,
          70,
        );
        res.end();
        return;
      }

      sendLog(
        "mailbox_sync",
        "success",
        `Discovered ${(rawMailboxes ?? []).length} mailbox folders (${(rawMailboxes ?? []).map((f) => f.name).join(", ")})`,
        80,
      );

      // ── Stage 4: First-time Email Cache Pre-Fetch ──
      sendLog(
        "email_fetch",
        "running",
        "Pre-fetching initial messages for INBOX...",
        85,
      );

      let initialCount = 0;
      try {
        const inboxData = await imap.selectMailbox("INBOX");
        initialCount = inboxData.emails.length;
        sendLog(
          "email_fetch",
          "success",
          `Pre-fetched ${initialCount} initial messages for INBOX`,
          92,
          { initialEmailCount: initialCount },
        );
      } catch (fetchErr: any) {
        sendLog(
          "email_fetch",
          "warning",
          `Initial email pre-fetch notice: ${fetchErr.message}. Messages will load on first view.`,
          92,
        );
      }

      // ── Stage 5: Provisioning Account & Session Token ──
      sendLog(
        "provision_account",
        "running",
        "Provisioning account in database and generating session token...",
        95,
      );

      // Upsert user in database (inserts new or updates existing record with new body credentials)
      const existingUser = await imapBaseService.upsertUser({
        ...config,
        imap_configured: true,
        smtp_configured: smtpConfigured,
      }, { keepStoredSmtp });

      if (existingUser?.id) {
        ImapFactory.getOrCreate(config.imap_username, config, existingUser.id);
        await activeAccounts.markActive(existingUser.id);
      }

      if (existingUser?.id && rawMailboxes) {
        await mailboxStorageService.saveMailboxes(
          existingUser.id,
          rawMailboxes,
        );
      }

      const enrichedMailboxes = await clientMailboxes(
        existingUser.id,
        rawMailboxes,
      );
      await imapCache.setMailboxes(config.imap_username, enrichedMailboxes, 30);
      const quota = await quotaOverviewSafe(config.imap_username, existingUser.id);

      const domain = MiscellaneousHelper.getOnlyDomainFromEmail(
        config.imap_username,
      );
      const signJWT = utils.signJWT(
        {
          mid: existingUser.id,
          email: config.imap_username,
          display_name:
            config.display_name || config.imap_username.split("@")[0],
          domain_name: domain,
          role: AppRoles.USER,
        },
        `${existingUser.id}`,
        "60d",
      );

      sendLog(
        "complete",
        "success",
        "Account setup complete! Welcome to AirSend.",
        100,
        {
          user: {
            mid: existingUser.id,
            email: config.imap_username,
            display_name:
              config.display_name || config.imap_username.split("@")[0],
            domain_name: domain,
          },
          token: signJWT,
          mailboxes: enrichedMailboxes,
          quota,
        },
      );
      res.end();
    } catch (error: any) {
      sendLog("error", "error", `Setup error: ${formatImapError(error)}`, 100);
      res.end();
    }
  }

  /**
   * Re-validates existing user connection.
   */
  async reLogin(req: Request, res: Response) {
    try {
      const isUser = await imapBaseService.getUserEmail(
        req.user?.email as string,
      );
      if (!isUser) {
        return sendError(res, "Not Authenticated", "Not Authenticated", 401);
      }

      const config = imapBaseService.configDTO(isUser) as ImapRequestBody;
      const data = await imapBaseService.loginUser(config, isUser.id);

      return sendSuccess(res, data, "Authenticated");
    } catch (error) {
      return sendError(res, error);
    }
  }

  /**
   * Logs out user, clears token cookie, and cleans up active connections.
   */
  async userLogout(req: Request, res: Response) {
    try {
      const userEmail = req.user?.email as string;
      const userMid = req.user?.uid || (req.user as any)?.mid;
      if (userMid) {
        ImapFactory.removeInstance(userMid);
        await activeAccounts.markInactive(userMid);
      }
      if (userEmail) {
        ImapFactory.removeInstance(userEmail);
        await imapCache.invalidateUser(userEmail);
      }

      res.clearCookie("access_token");
      return sendSuccess(res, null, "OK");
    } catch (error) {
      return sendError(res, error);
    }
  }

  /**
   * Returns user profile along with synchronized mailbox list.
   * Cache-first strategy: checks memory/redis cache, then PostgreSQL database.
   * Only triggers an IMAP sync on initial account setup.
   */
  async userProfile(req: Request, res: Response) {
    try {
      const userEmail = req.user?.email as string;
      if (!userEmail) {
        throw new Error("Login required");
      }

      const userMid = req.user?.uid || (req.user as any)?.mid;
      if (!userMid) {
        throw new Error("Login required");
      }
      const accountId = `acc-${userMid}`;

      const cachedProfile = await imapCache.getProfile(userEmail);
      if (cachedProfile) {
        return sendSuccess(res, cachedProfile);
      }

      // 1. Check in-memory/redis cache
      let enrichedMailboxes = await imapCache.getMailboxes(userEmail);

      // 2. Check PostgreSQL database (instant sub-millisecond read)
      if (!enrichedMailboxes && userMid) {
        const stored = await mailboxStorageService.getMailboxes(
          Number(userMid),
        );
        if (stored.length > 0) {
          enrichedMailboxes = mailboxStorageService.formatMailboxesForClient(
            stored,
            accountId,
          );
          await imapCache.setMailboxes(userEmail, enrichedMailboxes, 60);
        }
      }

      // 3. Fallback to live IMAP on first account load
      if (!enrichedMailboxes) {
        const imapService = await getAuthenticatedImapService(
          userEmail,
          userMid,
        );
        const rawMailboxes = (await imapService.syncFolders()) || [];

        if (userMid) {
          const saved = await mailboxStorageService.saveMailboxes(
            Number(userMid),
            rawMailboxes,
          );
          enrichedMailboxes = mailboxStorageService.formatMailboxesForClient(
            saved,
            accountId,
          );
        } else {
          enrichedMailboxes = enrichMailboxList(rawMailboxes, accountId);
        }

        await imapCache.setMailboxes(userEmail, enrichedMailboxes, 60);
      }

      const { iat, exp, iss, ...claims } = req.user as any;
      const profile = { ...claims, mailboxes: enrichedMailboxes };
      await imapCache.setProfile(userEmail, profile, 60);
      return sendSuccess(res, profile);
    } catch (error) {
      return sendError(res, error);
    }
  }

  /**
   * Returns list of configured accounts.
   */
  async listAccounts(req: Request, res: Response) {
    try {
      const userEmail = req.user?.email as string;
      const user = await imapBaseService.getUserEmail(userEmail);
      if (!user) {
        throw new Error("User not found");
      }

      const account = {
        id: `acc-${user.id}`,
        displayName: user.display_name || user.imap_username,
        email: user.imap_username,
        userName: user.imap_username,
        accountType:
          user.imap_host?.includes("outlook") ||
          user.imap_host?.includes("office365")
            ? "Microsoft 365"
            : user.imap_host?.includes("gmail")
              ? "Google"
              : "IMAP",
        imapHost: user.imap_host,
        imapPort: user.imap_port,
        imapSecurity: user.imap_secure ? "SslOnConnect" : "None",
        smtpHost: user.smtp_host,
        smtpPort: user.smtp_port,
        smtpSecurity: user.smtp_secure ? "SslOnConnect" : "StartTls",
        isDefault: true,
        requiresSignIn: !user.imap_configured,
        // False when setup finished in read-only IMAP mode (SMTP timed out); the web app offers to enable it.
        smtpConfigured: Boolean(user.smtp_configured),
        smtpUserName: user.smtp_username || user.imap_username,
        smtpSharesLogin:
          (user.smtp_username || user.imap_username) === user.imap_username &&
          (!user.smtp_password || user.smtp_password === user.imap_password),
      };

      return sendSuccess(res, [account]);
    } catch (error) {
      return sendError(res, error);
    }
  }

  /**
   * Autodiscovers IMAP and SMTP configurations using Thunderbird XML Autoconfig,
   * Outlook Autodiscover XML, and DNS MX records.
   */
  async autodiscover(req: Request, res: Response): Promise<void> {
    try {
      let email = (req.query?.email ||
        req.query?.emailaddress ||
        req.body?.email ||
        req.body?.imap_username) as string;

      if (!email && typeof req.body === "string") {
        const match = req.body.match(/<EMailAddress>([^<]+)<\/EMailAddress>/i);
        if (match) email = match[1]?.trim();
      }

      if (!email) {
        return sendError(res, "Email address is required", undefined, 400);
      }

      const result = await autodiscoverConfig(email);

      if (!result.success || !result.imap || !result.smtp) {
        return sendError(
          res,
          result.message ||
            `No email configuration found for domain "${result.domain}"`,
          undefined,
          404,
        );
      }

      const wantsXml =
        (req.path.endsWith(".xml") && !req.headers.accept?.includes("json")) ||
        req.query?.format === "xml" ||
        (Boolean(req.headers.accept?.includes("xml")) &&
          !req.headers.accept?.includes("json"));

      if (wantsXml) {
        const isOutlook =
          req.path.toLowerCase().includes("autodiscover") ||
          Boolean(
            req.body &&
            typeof req.body === "string" &&
            req.body.includes("schemas.microsoft.com"),
          );

        if (isOutlook) {
          res.setHeader("Content-Type", "application/xml; charset=utf-8");
          res.send(`<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
  <Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a">
    <User>
      <DisplayName>${escapeXml(result.displayName || result.email)}</DisplayName>
      <EMailAddress>${escapeXml(result.email)}</EMailAddress>
    </User>
    <Account>
      <AccountType>email</AccountType>
      <Action>settings</Action>
      <Protocol>
        <Type>IMAP</Type>
        <Server>${escapeXml(result.imap.host)}</Server>
        <Port>${escapeXml(result.imap.port)}</Port>
        <DomainRequired>off</DomainRequired>
        <LoginName>${escapeXml(result.imap.username)}</LoginName>
        <SPA>off</SPA>
        <SSL>${result.imap.secure ? "on" : "off"}</SSL>
        <AuthRequired>on</AuthRequired>
      </Protocol>
      <Protocol>
        <Type>SMTP</Type>
        <Server>${escapeXml(result.smtp.host)}</Server>
        <Port>${escapeXml(result.smtp.port)}</Port>
        <DomainRequired>off</DomainRequired>
        <LoginName>${escapeXml(result.smtp.username)}</LoginName>
        <SPA>off</SPA>
        <SSL>${result.smtp.secure ? "on" : "off"}</SSL>
        <AuthRequired>on</AuthRequired>
      </Protocol>
    </Account>
  </Response>
</Autodiscover>`);
          return;
        }

        res.setHeader("Content-Type", "application/xml; charset=utf-8");
        res.send(`<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="${escapeXml(result.domain)}">
    <domain>${escapeXml(result.domain)}</domain>
    <displayName>${escapeXml(result.displayName || result.domain)}</displayName>
    <displayShortName>${escapeXml(result.domain)}</displayShortName>
    <incomingServer type="imap">
      <hostname>${escapeXml(result.imap.host)}</hostname>
      <port>${escapeXml(result.imap.port)}</port>
      <socketType>${result.imap.secure ? "SSL" : "STARTTLS"}</socketType>
      <authentication>password-cleartext</authentication>
      <username>${escapeXml(result.imap.username)}</username>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>${escapeXml(result.smtp.host)}</hostname>
      <port>${escapeXml(result.smtp.port)}</port>
      <socketType>${result.smtp.secure ? "SSL" : "STARTTLS"}</socketType>
      <authentication>password-cleartext</authentication>
      <username>${escapeXml(result.smtp.username)}</username>
    </outgoingServer>
  </emailProvider>
</clientConfig>`);
        return;
      }

      // Standard JSON response: success: true (200), message: string, result: all data
      return sendSuccess(res, result, "Autodiscovery successful");
    } catch (error) {
      return sendError(res, error, "Autodiscovery failed", 500);
    }
  }
}

export const imapAuthService = new ImapAuthService();
