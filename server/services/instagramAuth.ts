import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type {
  InspectionCapabilityStatus,
  InstagramAuthStatus,
  InstagramMediaItem,
  ProviderCapability,
  ResolvedMediaReference,
} from "../../shared/types.js";
import { config } from "../config/env.js";
import { safeFetch } from "../security/ssrf.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

const GRAPH_VERSION = "v22.0";

interface StoredInstagramSession {
  accessTokenEncrypted: string;
  iv: string;
  authTag: string;
  userId: string;
  username: string;
  accountType: string;
  expiresAt: string | null;
  expired: boolean;
  connectedAt: string;
}

interface RawIgMediaNode {
  id?: string;
  caption?: string;
  media_type?: "VIDEO" | "IMAGE" | "CAROUSEL_ALBUM";
  media_url?: string;
  permalink?: string;
  thumbnail_url?: string;
  timestamp?: string;
  children?: {
    data?: RawIgMediaNode[];
  };
}

class InstagramAuthService {
  private pendingStates = new Map<string, number>();
  private sessionCache: StoredInstagramSession | null = null;
  private loaded = false;

  private get sessionFilePath(): string {
    return path.join(config.dataDir, "instagram-auth.json");
  }

  private get secretKeyPath(): string {
    return path.join(config.dataDir, ".auth-secret");
  }

  private getEncryptionKey(): Buffer {
    if (config.authEncryptionKey) {
      return crypto.createHash("sha256").update(config.authEncryptionKey).digest();
    }
    fs.mkdirSync(config.dataDir, { recursive: true });
    if (fs.existsSync(this.secretKeyPath)) {
      const hex = fs.readFileSync(this.secretKeyPath, "utf8").trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        return Buffer.from(hex, "hex");
      }
    }
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(this.secretKeyPath, generated.toString("hex"), { mode: 0o600 });
    return generated;
  }

  private encryptToken(token: string): { encrypted: string; iv: string; authTag: string } {
    const key = this.getEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      encrypted: encrypted.toString("base64"),
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
    };
  }

  private decryptToken(session: StoredInstagramSession): string | null {
    try {
      const key = this.getEncryptionKey();
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        key,
        Buffer.from(session.iv, "base64")
      );
      decipher.setAuthTag(Buffer.from(session.authTag, "base64"));
      const dec = Buffer.concat([
        decipher.update(Buffer.from(session.accessTokenEncrypted, "base64")),
        decipher.final(),
      ]);
      return dec.toString("utf8");
    } catch {
      return null;
    }
  }

  private loadSession(): StoredInstagramSession | null {
    if (this.loaded) return this.sessionCache;
    this.loaded = true;
    try {
      if (!fs.existsSync(this.sessionFilePath)) {
        this.sessionCache = null;
        return null;
      }
      const raw = fs.readFileSync(this.sessionFilePath, "utf8");
      this.sessionCache = JSON.parse(raw) as StoredInstagramSession;
      return this.sessionCache;
    } catch {
      this.sessionCache = null;
      return null;
    }
  }

  private async saveSession(session: StoredInstagramSession): Promise<void> {
    this.loaded = true;
    this.sessionCache = session;
    await fsp.mkdir(config.dataDir, { recursive: true });
    await fsp.writeFile(this.sessionFilePath, JSON.stringify(session, null, 2), {
      mode: 0o600,
    });
  }

  getMissingOAuthConfig(): string[] {
    const missing: string[] = [];
    if (!config.instagramAppId) missing.push("INSTAGRAM_APP_ID");
    if (!config.instagramAppSecret) missing.push("INSTAGRAM_APP_SECRET");
    if (!config.instagramRedirectUri) missing.push("INSTAGRAM_REDIRECT_URI");
    return missing;
  }

  isOAuthConfigured(): boolean {
    return this.getMissingOAuthConfig().length === 0;
  }

  getMetaAppAccessToken(): string {
    if (config.metaAppAccessToken) {
      return config.metaAppAccessToken;
    }
    if (config.facebookAppId && config.facebookAppSecret) {
      return `${config.facebookAppId}|${config.facebookAppSecret}`;
    }
    if (config.instagramAppId && config.instagramAppSecret) {
      return `${config.instagramAppId}|${config.instagramAppSecret}`;
    }
    return "";
  }

  getMissingOembedConfig(): string[] {
    if (this.getMetaAppAccessToken()) return [];
    return ["META_APP_ACCESS_TOKEN (or INSTAGRAM_APP_ID + INSTAGRAM_APP_SECRET)"];
  }

  isMetaOembedConfigured(): boolean {
    return this.getMissingOembedConfig().length === 0;
  }

  getAuthStatus(): InstagramAuthStatus {
    const missingConfig = this.getMissingOAuthConfig();
    const oauthConfigured = missingConfig.length === 0;
    const missingOembedConfig = this.getMissingOembedConfig();
    const metaOembedConfigured = missingOembedConfig.length === 0;
    const session = this.loadSession();
    if (!session) {
      return {
        oauthConfigured,
        missingConfig,
        metaOembedConfigured,
        missingOembedConfig,
        redirectUri: config.instagramRedirectUri,
        requiredScopes: ["instagram_business_basic"],
        connected: false,
        expired: false,
        expiresAt: null,
        account: null,
      };
    }

    const isTimeExpired = Boolean(
      session.expiresAt && new Date(session.expiresAt).getTime() <= Date.now()
    );
    const expired = session.expired || isTimeExpired;

    return {
      oauthConfigured,
      missingConfig,
      metaOembedConfigured,
      missingOembedConfig,
      redirectUri: config.instagramRedirectUri,
      requiredScopes: ["instagram_business_basic"],
      connected: !expired,
      expired,
      expiresAt: session.expiresAt,
      account: {
        userId: session.userId,
        username: session.username,
        accountType: session.accountType,
      },
    };
  }

  createOAuthAuthorizeUrl(): string {
    const missing = this.getMissingOAuthConfig();
    if (missing.length > 0) {
      throw new AppError(
        "BAD_REQUEST",
        `Missing Instagram OAuth configuration on the server: ${missing.join(", ")}. Set these in .env or connect using a Meta Developer User Access Token.`,
        400
      );
    }

    const now = Date.now();
    for (const [k, exp] of this.pendingStates.entries()) {
      if (exp <= now) this.pendingStates.delete(k);
    }

    const state = crypto.randomBytes(24).toString("hex");
    this.pendingStates.set(state, now + 10 * 60 * 1000);

    const url = new URL("https://www.instagram.com/oauth/authorize");
    url.searchParams.set("client_id", config.instagramAppId);
    url.searchParams.set("redirect_uri", config.instagramRedirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "instagram_business_basic");
    url.searchParams.set("state", state);
    return url.toString();
  }

  async handleOAuthCallback(code: string, state: string): Promise<InstagramAuthStatus> {
    if (!this.isOAuthConfigured()) {
      throw new AppError("BAD_REQUEST", "Instagram OAuth is not configured on this server.", 400);
    }
    const exp = this.pendingStates.get(state);
    this.pendingStates.delete(state);
    if (!exp || exp <= Date.now()) {
      throw new AppError(
        "AUTH_REQUIRED",
        "OAuth session expired or invalid state. Please start Instagram sign-in again.",
        400
      );
    }

    const body = new URLSearchParams({
      client_id: config.instagramAppId,
      client_secret: config.instagramAppSecret,
      grant_type: "authorization_code",
      redirect_uri: config.instagramRedirectUri,
      code,
    });

    let tokenRes: Response;
    try {
      tokenRes = await fetch("https://api.instagram.com/oauth/access_token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new AppError(
        "AUTH_REQUIRED",
        "Could not reach Instagram OAuth token service. Please try again.",
        502
      );
    }

    const shortJson = (await tokenRes.json().catch(() => null)) as {
      access_token?: string;
      error_message?: string;
    } | null;

    if (!tokenRes.ok || !shortJson?.access_token) {
      throw new AppError(
        "AUTH_REQUIRED",
        shortJson?.error_message || "Could not complete Instagram OAuth token exchange.",
        401
      );
    }

    // Exchange for 60-day long-lived token
    let finalToken = shortJson.access_token;
    let expiresInSec = 3600;

    const longUrl = new URL("https://graph.instagram.com/access_token");
    longUrl.searchParams.set("grant_type", "ig_exchange_token");
    longUrl.searchParams.set("client_secret", config.instagramAppSecret);
    longUrl.searchParams.set("access_token", shortJson.access_token);

    try {
      const { response: longRes } = await safeFetch(longUrl.toString(), { timeoutMs: 10000 });
      const longJson = (await longRes.json().catch(() => null)) as {
        access_token?: string;
        expires_in?: number;
      } | null;
      if (longRes.ok && longJson?.access_token) {
        finalToken = longJson.access_token;
        if (typeof longJson.expires_in === "number") {
          expiresInSec = longJson.expires_in;
        }
      }
    } catch {
      // Keep short-lived token if exchange fails
    }

    return this.verifyAndStoreToken(finalToken, expiresInSec);
  }

  async connectWithAccessToken(rawToken: string): Promise<InstagramAuthStatus> {
    const cleaned = rawToken.trim();
    if (!cleaned || cleaned.length < 20) {
      throw new AppError("BAD_REQUEST", "Please enter a valid Instagram User Access Token.", 400);
    }
    return this.verifyAndStoreToken(cleaned, 60 * 24 * 60 * 60);
  }

  private async verifyAndStoreToken(
    accessToken: string,
    expiresInSec: number
  ): Promise<InstagramAuthStatus> {
    const meUrl = new URL(`https://graph.instagram.com/${GRAPH_VERSION}/me`);
    meUrl.searchParams.set("fields", "user_id,username,account_type");
    meUrl.searchParams.set("access_token", accessToken);

    const { response } = await safeFetch(meUrl.toString(), { timeoutMs: 12000 });
    const data = (await response.json().catch(() => null)) as {
      id?: string;
      user_id?: string;
      username?: string;
      account_type?: string;
      data?: Array<{ user_id?: string; username?: string; account_type?: string }>;
      error?: { message?: string; code?: number };
    } | null;

    if (!response.ok || data?.error) {
      throw new AppError(
        "AUTH_REQUIRED",
        data?.error?.message ||
          "Instagram rejected the access token. Ensure this is a valid Business or Creator token with instagram_business_basic permission.",
        401
      );
    }

    const profile = Array.isArray(data?.data) ? data.data[0] : data;
    const userId = profile?.user_id || data?.id;
    const username = profile?.username;
    const accountType = profile?.account_type || "Professional";

    if (!userId || !username) {
      throw new AppError(
        "AUTH_REQUIRED",
        "Instagram profile details could not be verified for this token.",
        401
      );
    }

    const sealed = this.encryptToken(accessToken);
    const expiresAt = new Date(Date.now() + expiresInSec * 1000).toISOString();

    await this.saveSession({
      accessTokenEncrypted: sealed.encrypted,
      iv: sealed.iv,
      authTag: sealed.authTag,
      userId: String(userId),
      username,
      accountType,
      expiresAt,
      expired: false,
      connectedAt: new Date().toISOString(),
    });

    logger.info("Connected Instagram Professional account", { username, accountType });
    return this.getAuthStatus();
  }

  async refreshToken(capability?: ProviderCapability): Promise<InstagramAuthStatus> {
    const token = await this.requireActiveToken(capability);
    const url = new URL("https://graph.instagram.com/refresh_access_token");
    url.searchParams.set("grant_type", "ig_refresh_token");
    url.searchParams.set("access_token", token);

    const { response } = await safeFetch(url.toString(), { timeoutMs: 10000 });
    const data = (await response.json().catch(() => null)) as {
      access_token?: string;
      expires_in?: number;
      error?: { message?: string };
    } | null;

    if (!response.ok || !data?.access_token) {
      await this.markExpired();
      throw new AppError(
        "INSTAGRAM_TOKEN_EXPIRED",
        data?.error?.message || "Your Instagram session expired and could not be refreshed. Please reconnect.",
        401,
        capability,
        { instagramState: "auth_expired", instagramAuth: this.getAuthStatus() }
      );
    }

    return this.verifyAndStoreToken(
      data.access_token,
      typeof data.expires_in === "number" ? data.expires_in : 60 * 24 * 60 * 60
    );
  }

  async markExpired(): Promise<void> {
    const session = this.loadSession();
    if (!session) return;
    await this.saveSession({ ...session, expired: true });
  }

  async disconnect(): Promise<void> {
    this.loaded = true;
    this.sessionCache = null;
    await fsp.rm(this.sessionFilePath, { force: true }).catch(() => {});
    logger.info("Disconnected Instagram account");
  }

  async requireActiveToken(
    capability?: ProviderCapability,
    resolution?: ResolvedMediaReference,
    capabilityStatus?: InspectionCapabilityStatus
  ): Promise<string> {
    const session = this.loadSession();
    if (!session) {
      throw new AppError(
        "INSTAGRAM_AUTH_REQUIRED",
        "Instagram's official API only supports eligible content from a connected Instagram Professional (Business or Creator) account that you own, not arbitrary public URLs. Connect a Professional account if you own this post, or import files from your official Instagram Data Export.",
        401,
        capability,
        {
          instagramState: "connect_account",
          instagramAuth: this.getAuthStatus(),
          resolution,
          capabilityStatus,
        }
      );
    }

    const isTimeExpired = Boolean(
      session.expiresAt && new Date(session.expiresAt).getTime() <= Date.now()
    );
    const decrypted = this.decryptToken(session);

    if (session.expired || isTimeExpired || !decrypted) {
      if (!session.expired) {
        await this.markExpired();
      }
      throw new AppError(
        "INSTAGRAM_TOKEN_EXPIRED",
        "Your Instagram authentication has expired. Reconnect your Professional account to continue accessing authorized media.",
        401,
        capability,
        {
          instagramState: "auth_expired",
          instagramAuth: this.getAuthStatus(),
          resolution,
          capabilityStatus: capabilityStatus
            ? {
                ...capabilityStatus,
                authenticationRequired: true,
                reason: "Instagram Professional session expired.",
              }
            : undefined,
        }
      );
    }

    return decrypted;
  }

  async verifyStoredSessionLive(signal?: AbortSignal): Promise<{
    ok: boolean;
    username?: string;
    error?: string;
  }> {
    const status = this.getAuthStatus();
    if (!status.connected) {
      return {
        ok: false,
        error: status.expired
          ? "Stored Instagram session expired."
          : "No Instagram Professional account is connected.",
      };
    }

    try {
      const token = await this.requireActiveToken();
      const meUrl = new URL(`https://graph.instagram.com/${GRAPH_VERSION}/me`);
      meUrl.searchParams.set("fields", "user_id,username,account_type");
      meUrl.searchParams.set("access_token", token);
      const { response } = await safeFetch(meUrl.toString(), { timeoutMs: 8000, signal });
      const data = (await response.json().catch(() => null)) as {
        username?: string;
        data?: Array<{ username?: string }>;
        error?: { message?: string };
      } | null;
      if (!response.ok || data?.error) {
        return {
          ok: false,
          error: data?.error?.message || `Graph API returned HTTP ${response.status}`,
        };
      }
      const username = data?.username || data?.data?.[0]?.username || status.account?.username;
      return { ok: true, username };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Verification failed" };
    }
  }

  async listAccountMedia(
    signal?: AbortSignal,
    capability?: ProviderCapability,
    maxPages = 3,
    resolution?: ResolvedMediaReference,
    capabilityStatus?: InspectionCapabilityStatus
  ): Promise<InstagramMediaItem[]> {
    const token = await this.requireActiveToken(capability, resolution, capabilityStatus);
    const items: InstagramMediaItem[] = [];

    let nextUrl: string | null = (() => {
      const u = new URL(`https://graph.instagram.com/${GRAPH_VERSION}/me/media`);
      u.searchParams.set(
        "fields",
        "id,caption,media_type,media_url,permalink,thumbnail_url,timestamp,children{id,media_type,media_url,thumbnail_url}"
      );
      u.searchParams.set("limit", "25");
      u.searchParams.set("access_token", token);
      return u.toString();
    })();

    for (let page = 0; page < maxPages && nextUrl; page++) {
      const { response } = await safeFetch(nextUrl, {
        timeoutMs: config.metadataTimeoutMs,
        signal,
      });
      const json = (await response.json().catch(() => null)) as {
        data?: RawIgMediaNode[];
        paging?: { next?: string };
        error?: { message?: string; code?: number; type?: string };
      } | null;

      if (!response.ok || json?.error) {
        const errCode = json?.error?.code;
        if (response.status === 401 || errCode === 190 || json?.error?.type === "OAuthException") {
          await this.markExpired();
          throw new AppError(
            "INSTAGRAM_TOKEN_EXPIRED",
            "Your Instagram access token is invalid or expired. Please reconnect your account.",
            401,
            capability,
            {
              instagramState: "auth_expired",
              instagramAuth: this.getAuthStatus(),
              resolution,
              capabilityStatus,
            }
          );
        }
        throw new AppError(
          "MEDIA_UNAVAILABLE",
          json?.error?.message || "Could not retrieve media from the Instagram Graph API.",
          502
        );
      }

      for (const node of json?.data || []) {
        if (!node.id || !node.permalink) continue;
        const mediaType = node.media_type || "IMAGE";
        const videoChild = node.children?.data?.find(
          (c) => c.media_type === "VIDEO" && Boolean(c.media_url)
        );
        const resolvedMediaUrl =
          mediaType === "VIDEO"
            ? node.media_url || null
            : mediaType === "CAROUSEL_ALBUM"
              ? videoChild?.media_url || node.media_url || null
              : node.media_url || null;

        const hasDownloadableVideo = Boolean(
          (mediaType === "VIDEO" && node.media_url) ||
            (mediaType === "CAROUSEL_ALBUM" && videoChild?.media_url)
        );

        items.push({
          id: node.id,
          caption: node.caption ?? null,
          mediaType,
          mediaUrl: resolvedMediaUrl,
          permalink: node.permalink,
          thumbnailUrl: node.thumbnail_url || (mediaType === "IMAGE" ? node.media_url || null : null),
          timestamp: node.timestamp ?? null,
          hasDownloadableVideo,
        });
      }

      nextUrl = json?.paging?.next || null;
    }

    return items;
  }
}

export const instagramAuth = new InstagramAuthService();
