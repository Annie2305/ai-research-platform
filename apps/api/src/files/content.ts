import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import type { ServerResponse } from "node:http";
import { CONTENT_ORIGIN_PREVIEW_TYPES, contentOriginHeaders, hasSignatureOf, signatureLength } from "@arp/shared-types/file-serving";
import { AccessDenied, ApiProblem, isDenial, notFound } from "../errors.ts";
import { recordAudit } from "../audit/audit.ts";
import type { Files } from "./files.ts";

/**
 * Preview and download tokens (ADR-017, security-boundaries §5 and §7, I-6).
 * - Preview: bound to (user, version, `preview`), multi-use within the TTL, re-authorised on every content-origin fetch.
 * - Download: bound to (user, version, `download`), single use, re-authorised at redemption, always an attachment.
 * Tokens are 256-bit random values; only their SHA-256 is stored or logged.
 */
export const TOKEN_TTL_SECONDS = 5 * 60; // [P] security-boundaries §7
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Images get their Content-Type only after a magic-byte check of the bytes being served (§5.2). */
const previewable = (mediaType: string, bytes: Buffer) => CONTENT_ORIGIN_PREVIEW_TYPES.has(mediaType) && hasSignatureOf(mediaType, bytes);

export interface ContentConfig {
  /** Public origin of the content listener, for preview URLs. */
  contentOrigin: string;
  /** The app origin allowed to frame previews (`frame-ancestors`). */
  appOrigin: string;
}

export class ContentTokens {
  constructor(private readonly pool: pg.Pool, private readonly files: Files, private readonly config: ContentConfig) {}

  /** Authorises from metadata alone (audit #7). A preview reads at most the media type's signature bytes; the
   * bytes themselves are verified when the token is used. */
  private async issue(user: string, fileId: string, versionId: string, purpose: "preview" | "download") {
    const { file, version } = await this.files.version(user, fileId, { id: versionId });
    if (purpose === "preview") {
      const type = version.media_type!, n = signatureLength(type);
      const head = n && CONTENT_ORIGIN_PREVIEW_TYPES.has(type) ? (await this.files.readRange(user, fileId, versionId, 0, n, false)).bytes : Buffer.alloc(0);
      if (!previewable(type, head)) throw new ApiProblem(415, "unsupported_media_type", "This file type can't be previewed; download it instead");
    }
    const token = randomBytes(32).toString("base64url");
    const expires = (await this.pool.query<{ expires_at: Date }>(
      `INSERT INTO access_tokens(token_sha256,user_id,file_version_id,workbench_id,purpose,expires_at)
       VALUES($1,$2,$3,$4,$5, now() + make_interval(secs => $6)) RETURNING expires_at`,
      [hash(token), user, versionId, file.workbench_id, purpose, TOKEN_TTL_SECONDS])).rows[0]!.expires_at;
    return { token, expires_at: expires.toISOString() };
  }

  async preview(user: string, fileId: string, versionId: string) {
    const { token, expires_at } = await this.issue(user, fileId, versionId, "preview");
    return { url: `${this.config.contentOrigin}/p/${token}`, expires_at };
  }

  /** Root-relative, so the browser fetches it through the app origin's API path like any other API request. */
  async downloadLink(user: string, fileId: string, versionId: string) {
    const { token, expires_at } = await this.issue(user, fileId, versionId, "download");
    return { url: `/api/v1/downloads/${token}`, expires_at };
  }

  private async owner(tokenHash: string) {
    return (await this.pool.query<{ user_id: string; file_id: string; file_version_id: string; workbench_id: string; purpose: string }>(
      "SELECT t.user_id, v.file_id, t.file_version_id, t.workbench_id, t.purpose FROM access_tokens t JOIN file_versions v ON v.id=t.file_version_id WHERE t.token_sha256=$1", [tokenHash])).rows[0];
  }

  /**
   * Reads the token's version as its owner. A refusal because the owner lost access since issue (removed, disabled)
   * is an authorisation denial, recorded for the token's owner (AR-13.4); the caller gets 404 whatever the reason
   * (removed, demoted, disabled).
   */
  private async readAsOwner(t: NonNullable<Awaited<ReturnType<ContentTokens["owner"]>>>, requestId: string | undefined) {
    try {
      return await this.files.read(t.user_id, t.file_id, t.file_version_id);
    } catch (e) {
      if (isDenial(e)) {
        await recordAudit(this.pool, {
          actorUserId: t.user_id, actorKind: "user", action: "authorization.denied", outcome: "denied", workbenchId: t.workbench_id,
          resourceType: "file_version", resourceId: t.file_version_id, requestId: requestId ?? null,
          details: { route: t.purpose === "preview" ? "GET /p/:token" : "GET /api/v1/downloads/:token", code: e.code, ...(e instanceof AccessDenied ? { denied_action: e.action } : {}) },
        }).catch((err: Error) => console.error(JSON.stringify({ msg: "audit event not recorded", request_id: requestId ?? null, error: err.message })));
        throw notFound(); // a token whose owner is no longer authorised is simply not found (contract), never 403
      }
      throw e;
    }
  }

  /** Download redemption: consumed atomically first (single use even under concurrency), then re-authorised. */
  async redeemDownload(token: string, requestId?: string) {
    if (!TOKEN.test(token)) throw notFound();
    const h = hash(token);
    const used = await this.pool.query("UPDATE access_tokens SET used_at=now() WHERE token_sha256=$1 AND purpose='download' AND used_at IS NULL AND expires_at > now()", [h]);
    if (!used.rowCount) throw notFound();
    const t = (await this.owner(h))!;
    return this.readAsOwner(t, requestId); // 404 if access was lost since issue
  }

  /** Content-origin fetch: re-authorised every time; never reads cookies or any other credential. */
  async servePreview(token: string, res: ServerResponse, requestId?: string): Promise<void> {
    if (!TOKEN.test(token)) throw notFound();
    const h = hash(token);
    const live = await this.pool.query("SELECT 1 FROM access_tokens WHERE token_sha256=$1 AND purpose='preview' AND expires_at > now()", [h]);
    if (!live.rowCount) throw notFound();
    const t = (await this.owner(h))!;
    const read = await this.readAsOwner(t, requestId);
    if (!previewable(read.version.media_type!, read.bytes)) throw notFound();
    res.writeHead(200, { ...contentOriginHeaders(read.version.media_type!, this.config.appOrigin), "content-length": String(read.bytes.length) });
    res.end(read.bytes);
  }

}

/** Expired tokens carry no rights; the job-worker deletes them an hour after expiry. */
export async function purgeExpiredTokens(pool: pg.Pool): Promise<number> {
  return (await pool.query("DELETE FROM access_tokens WHERE expires_at < now() - interval '1 hour'")).rowCount ?? 0;
}
