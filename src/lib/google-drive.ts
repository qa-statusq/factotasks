import { createSign } from "node:crypto";
import { fetchWithin, fetchHeadersWithin, isTransientFetchError } from "./fetch-timeout";

/**
 * Google Drive through a SERVICE ACCOUNT — the panel's own robot identity,
 * a Content manager of the team's Shared Drive. No OAuth, no consent screen,
 * nobody connects anything: the key is a server secret like the Supabase one.
 *
 *   GOOGLE_SERVICE_ACCOUNT_JSON  the key file's JSON, as one line
 *   GOOGLE_DRIVE_ID              the Shared Drive the recordings live in
 *
 * Uploads are resumable (8 MiB chunks relayed by the API), playback and
 * download stream through the panel with Range support, sharing adds a Drive
 * permission for the e-mail (Google sends the invitation).
 */

const DRIVE = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const SCOPE = "https://www.googleapis.com/auth/drive";

/** Chunk size for resumable uploads: a multiple of 256 KiB, well under Cloud Run's 32 MiB request limit. */
export const DRIVE_CHUNK_BYTES = 8 * 1024 * 1024;

interface ServiceKey {
  client_email: string;
  private_key: string;
}

let keyCache: ServiceKey | null | undefined;
export function serviceKey(): ServiceKey | null {
  if (keyCache !== undefined) return keyCache;
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) return (keyCache = null);
  try {
    const k = JSON.parse(raw) as Partial<ServiceKey>;
    keyCache = k.client_email && k.private_key ? { client_email: k.client_email, private_key: k.private_key.replace(/\\n/g, "\n") } : null;
  } catch {
    keyCache = null;
  }
  return keyCache;
}

function driveId(): string | null {
  return process.env.GOOGLE_DRIVE_ID?.trim() || null;
}

/** True when both the key and the Shared Drive are configured. */
export function driveConfigured(): boolean {
  return !!serviceKey() && !!driveId();
}

/* Ceilings for each kind of call, so no request ever hangs on Google. */
const T_SMALL = 20_000; // metadata, permissions, rename, delete, token
const T_BYTES = 120_000; // a whole upload request (a few tens of MB at most) or one 8 MiB chunk
const T_HEADERS = 30_000; // file bytes: the answer must START within this; it then streams freely
const T_CONVERT = 60_000; // Google converting / exporting a document

/**
 * fetch with a timeout; an IDEMPOTENT call (`retry`) is tried once more after a dropped
 * connection or a 429/5xx answer. `stream`: only the headers are timed (file bytes).
 */
async function gfetch(url: string, init: RequestInit, ms: number, opts: { retry?: boolean; stream?: boolean } = {}): Promise<Response> {
  const once = () => (opts.stream ? fetchHeadersWithin(url, init, ms) : fetchWithin(url, init, ms));
  if (!opts.retry) return once();
  try {
    const r = await once();
    if (r.status !== 429 && r.status < 500) return r;
    await r.body?.cancel().catch(() => undefined);
  } catch (e) {
    if (!isTransientFetchError(e)) throw e;
  }
  await new Promise((res) => setTimeout(res, 400));
  return once();
}

let tokenCache: { token: string; exp: number } | null = null;
let tokenInflight: Promise<string> | null = null;
const b64 = (o: unknown) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");

/** A bearer token for the robot (cached until a minute before it expires). */
async function driveToken(): Promise<string> {
  if (!serviceKey()) throw new Error("Recording storage is not configured");
  if (tokenCache && tokenCache.exp - 60_000 > Date.now()) return tokenCache.token;
  // One refresh at a time: a burst of requests on a cold instance shares one token call.
  tokenInflight ??= fetchToken().finally(() => {
    tokenInflight = null;
  });
  return tokenInflight;
}

async function fetchToken(): Promise<string> {
  const key = serviceKey()!;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: key.client_email, scope: SCOPE, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(key.private_key, "base64url");
  // Asking for a token twice is harmless: retried.
  const r = await gfetch(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
    },
    T_SMALL,
    { retry: true }
  );
  const j = (await r.json()) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!r.ok || !j.access_token) throw new Error(`Google token: ${j.error_description || j.error || r.status}`);
  tokenCache = { token: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return tokenCache.token;
}

async function authHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  return { authorization: `Bearer ${await driveToken()}`, ...extra };
}

export class DriveError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function driveErr(r: Response, what: string): Promise<DriveError> {
  let detail = "";
  try {
    const j = (await r.json()) as { error?: { message?: string } };
    detail = j.error?.message ?? "";
  } catch {
    /* no body */
  }
  return new DriveError(r.status, `${what} failed (${r.status})${detail ? `: ${detail}` : ""}`);
}

const folderCache = new Map<string, string>();
/** The id of a folder with this name at the Shared Drive's root — created on first use, remembered afterwards. */
export async function ensureFolder(name: string): Promise<string> {
  const parent = driveId();
  if (!parent) throw new Error("Recording storage is not configured");
  const cached = folderCache.get(name);
  if (cached) return cached;
  const q = `name = '${name.replace(/'/g, "\\'")}' and '${parent}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const found = await gfetch(`${DRIVE}/files?q=${encodeURIComponent(q)}&corpora=drive&driveId=${encodeURIComponent(parent)}&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id)`, { headers: await authHeaders() }, T_SMALL, { retry: true });
  if (!found.ok) throw await driveErr(found, "Looking up the folder");
  const files = ((await found.json()) as { files?: { id: string }[] }).files ?? [];
  let id = files[0]?.id;
  if (!id) {
    const made = await gfetch(`${DRIVE}/files?supportsAllDrives=true&fields=id`, { method: "POST", headers: await authHeaders({ "content-type": "application/json" }), body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: [parent] }) }, T_SMALL);
    if (!made.ok) throw await driveErr(made, "Creating the folder");
    id = ((await made.json()) as { id: string }).id;
  }
  if (folderCache.size > 50) folderCache.clear();
  folderCache.set(name, id);
  return id;
}

/** The id of a folder at the Shared Drive's root, or null when there is none (never creates one). */
export async function findFolder(name: string): Promise<string | null> {
  const parent = driveId();
  if (!parent) throw new Error("Recording storage is not configured");
  const cached = folderCache.get(name);
  if (cached) return cached;
  const q = `name = '${name.replace(/'/g, "\\'")}' and '${parent}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const r = await gfetch(`${DRIVE}/files?q=${encodeURIComponent(q)}&corpora=drive&driveId=${encodeURIComponent(parent)}&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id)`, { headers: await authHeaders() }, T_SMALL, { retry: true });
  if (!r.ok) throw await driveErr(r, "Looking up the folder");
  return ((await r.json()) as { files?: { id: string }[] }).files?.[0]?.id ?? null;
}

/** The Shared Drive's own id (its root folder), or null when it isn't configured. */
export function driveRootId(): string | null {
  return driveId();
}

export interface ListedFile {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  createdTime: string;
  /** The last change was made by the panel's robot (a file a person touched never counts). */
  byPanel: boolean;
}

/**
 * Every file (not folders, not binned) directly inside one folder of the Shared Drive, page by page.
 * Stops at `max` files: a shorter list only ever means fewer files considered, never a wrong one.
 */
export async function listFolder(parentId: string, max = 50_000): Promise<ListedFile[]> {
  const drive = driveId();
  if (!drive) throw new Error("Recording storage is not configured");
  const q = `'${parentId.replace(/'/g, "")}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`;
  const out: ListedFile[] = [];
  let page: string | undefined;
  do {
    const url = `${DRIVE}/files?q=${encodeURIComponent(q)}&corpora=drive&driveId=${encodeURIComponent(drive)}&includeItemsFromAllDrives=true&supportsAllDrives=true&pageSize=1000&fields=${encodeURIComponent("nextPageToken,files(id,name,size,mimeType,createdTime,lastModifyingUser(me))")}${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`;
    const r = await gfetch(url, { headers: await authHeaders() }, T_SMALL, { retry: true });
    if (!r.ok) throw await driveErr(r, "Listing the files");
    const j = (await r.json()) as { nextPageToken?: string; files?: { id: string; name: string; size?: string; mimeType: string; createdTime: string; lastModifyingUser?: { me?: boolean } }[] };
    for (const f of j.files ?? []) out.push({ id: f.id, name: f.name, size: Number(f.size ?? 0), mimeType: f.mimeType, createdTime: f.createdTime, byPanel: f.lastModifyingUser?.me === true });
    page = j.nextPageToken;
  } while (page && out.length < max);
  return out;
}

/** Upload a whole small file (≤ a few tens of MB) in one multipart request; returns the file id. */
export async function uploadBytes(name: string, mime: string, bytes: Uint8Array, parentId: string): Promise<string> {
  const boundary = `ft${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const enc = new TextEncoder();
  const head = enc.encode(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [parentId], mimeType: mime })}\r\n--${boundary}\r\ncontent-type: ${mime}\r\n\r\n`);
  const tail = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + bytes.length + tail.length);
  body.set(head, 0);
  body.set(bytes, head.length);
  body.set(tail, head.length + bytes.length);
  const r = await gfetch(`${UPLOAD}/files?uploadType=multipart&supportsAllDrives=true&fields=id`, { method: "POST", headers: await authHeaders({ "content-type": `multipart/related; boundary=${boundary}`, "content-length": String(body.length) }), body }, T_BYTES);
  if (!r.ok) throw await driveErr(r, "Uploading the file");
  return ((await r.json()) as { id: string }).id;
}

/**
 * Open a resumable upload session in the Shared Drive; returns the session URI (valid for a week).
 * `origin` lets that browser origin PUT the bytes to the session itself (Google answers it with
 * CORS headers) — the URI is the only credential, so it is handed to the uploader alone.
 * No file exists until the last byte arrives: an abandoned session leaves nothing behind.
 */
export async function createUploadSession(name: string, mime: string, totalBytes: number | null, opts: { parent?: string; origin?: string; appProperties?: Record<string, string> } = {}): Promise<string> {
  const parent = opts.parent ?? driveId();
  if (!parent) throw new Error("Recording storage is not configured");
  const r = await gfetch(`${UPLOAD}/files?uploadType=resumable&supportsAllDrives=true`, {
    method: "POST",
    headers: await authHeaders({ "content-type": "application/json; charset=UTF-8", "x-upload-content-type": mime, ...(totalBytes ? { "x-upload-content-length": String(totalBytes) } : {}), ...(opts.origin ? { origin: opts.origin } : {}) }),
    body: JSON.stringify({ name, parents: [parent], mimeType: mime, ...(opts.appProperties ? { appProperties: opts.appProperties } : {}) }),
  }, T_SMALL);
  if (!r.ok) throw await driveErr(r, "Starting the upload");
  const uri = r.headers.get("location");
  if (!uri) throw new DriveError(500, "Google returned no upload session");
  return uri;
}

interface ChunkResult {
  done: boolean;
  /** Bytes Google has so far (next chunk starts here). */
  received: number;
  file?: { id: string; name: string; size?: string; mimeType?: string };
}

/**
 * Relay one chunk of the file to its upload session. `total` is null while the
 * recording is still running (Google accepts "bytes a-b/*"); the last chunk
 * carries the real total. An empty body with a total closes an upload whose
 * bytes have all arrived already.
 */
export async function uploadChunk(sessionUri: string, body: ArrayBuffer, offset: number, total: number | null): Promise<ChunkResult> {
  const end = offset + body.byteLength - 1;
  const range = body.byteLength ? `bytes ${offset}-${end}/${total ?? "*"}` : `bytes */${total}`;
  const r = await gfetch(sessionUri, {
    method: "PUT",
    headers: { "content-length": String(body.byteLength), "content-range": range },
    body: body.byteLength ? body : undefined,
  }, T_BYTES);
  if (r.status === 308) {
    const range = r.headers.get("range"); // "bytes=0-8388607"
    const received = range ? Number(range.split("-")[1]) + 1 : Math.max(0, end + 1);
    return { done: false, received };
  }
  if (r.ok) {
    const file = (await r.json()) as ChunkResult["file"];
    return { done: true, received: total ?? offset + body.byteLength, file };
  }
  throw await driveErr(r, "Uploading");
}

/** Where an interrupted upload stands, so the browser can resume. */
export async function uploadStatus(sessionUri: string, total: number | null): Promise<ChunkResult> {
  const r = await gfetch(sessionUri, { method: "PUT", headers: { "content-length": "0", "content-range": `bytes */${total ?? "*"}` } }, T_SMALL, { retry: true });
  if (r.status === 308) {
    const range = r.headers.get("range");
    return { done: false, received: range ? Number(range.split("-")[1]) + 1 : 0 };
  }
  if (r.ok) {
    const file = (await r.json()) as ChunkResult["file"];
    // The session's default answer carries no size: ask for it, so a recovered recording is never
    // saved as 0 bytes (served as empty — unplayable).
    if (file?.id && !file.size) {
      const size = await fileSize(file.id).catch(() => 0);
      if (size > 0) file.size = String(size);
    }
    return { done: true, received: total ?? (file?.size ? Number(file.size) : 0), file };
  }
  throw await driveErr(r, "Checking the upload");
}

/** The file's bytes, honouring a Range header so <video> can seek. */
export async function streamFile(fileId: string, range: string | null): Promise<Response> {
  const r = await gfetch(`${DRIVE}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { headers: await authHeaders(range ? { range } : {}) }, T_HEADERS, { retry: true, stream: true });
  if (!r.ok && r.status !== 206) throw await driveErr(r, "Streaming the file");
  return r;
}

export async function renameFile(fileId: string, name: string): Promise<void> {
  const r = await gfetch(`${DRIVE}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, { method: "PATCH", headers: await authHeaders({ "content-type": "application/json" }), body: JSON.stringify({ name }) }, T_SMALL, { retry: true });
  if (!r.ok) throw await driveErr(r, "Renaming");
}

/** Move to the Shared Drive's bin (the bin empties itself after 30 days). */
export async function trashFile(fileId: string): Promise<void> {
  const r = await gfetch(`${DRIVE}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, { method: "PATCH", headers: await authHeaders({ "content-type": "application/json" }), body: JSON.stringify({ trashed: true }) }, T_SMALL, { retry: true });
  if (!r.ok && r.status !== 404) throw await driveErr(r, "Deleting");
}

/**
 * Delete for good — the file never reaches the Shared Drive's bin. That needs the
 * panel's robot to be a MANAGER of the Shared Drive (a Content manager may only
 * bin); until it is, Google answers 403 and the file is binned instead, so a
 * delete never fails because of the role.
 */
export async function deleteFile(fileId: string): Promise<"deleted" | "binned"> {
  const r = await gfetch(`${DRIVE}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, { method: "DELETE", headers: await authHeaders() }, T_SMALL, { retry: true });
  if (r.ok || r.status === 404) return "deleted";
  if (r.status === 403) {
    console.warn("[storage] permanent delete refused (robot is not a Manager of the Shared Drive) — binned instead");
    await trashFile(fileId);
    return "binned";
  }
  throw await driveErr(r, "Deleting");
}

/** The (not binned) file in the Shared Drive carrying this app property, with what the panel checks before recording it. */
export async function findByAppProperty(key: string, value: string): Promise<{ id: string; name: string; size: number; mimeType: string } | null> {
  const parent = driveId();
  if (!parent) throw new Error("Recording storage is not configured");
  const q = `appProperties has { key='${key}' and value='${value.replace(/'/g, "")}' } and trashed = false`;
  const r = await gfetch(`${DRIVE}/files?q=${encodeURIComponent(q)}&corpora=drive&driveId=${encodeURIComponent(parent)}&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,size,mimeType)`, { headers: await authHeaders() }, T_SMALL, { retry: true });
  if (!r.ok) throw await driveErr(r, "Looking up the upload");
  const f = ((await r.json()) as { files?: { id: string; name: string; size?: string; mimeType: string }[] }).files?.[0];
  return f ? { id: f.id, name: f.name, size: Number(f.size ?? 0), mimeType: f.mimeType } : null;
}

/**
 * The file a browser just finished uploading into a session the panel opened. The reliable way is by
 * id: the storage hands the new file's id back on the last piece, the browser passes it on, and a
 * direct read by id sees the file at once; it only counts if it carries this upload's stamp (so an id
 * can't claim someone else's file), sits in the team drive and isn't trashed. Without an id (or an id
 * that doesn't check out) it falls back to searching by the stamp, asked a few times over ~10 s,
 * because search only catches up with a brand-new file after a moment. null = not there.
 */
export async function findUpload(key: string, value: string, fileId?: unknown): Promise<{ id: string; name: string; size: number; mimeType: string } | null> {
  const drive = driveId();
  if (!drive) throw new Error("Recording storage is not configured");
  if (typeof fileId === "string" && /^[A-Za-z0-9_-]{10,200}$/.test(fileId)) {
    const r = await gfetch(`${DRIVE}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,name,size,mimeType,trashed,driveId,appProperties`, { headers: await authHeaders() }, T_SMALL, { retry: true });
    if (r.ok) {
      const f = (await r.json()) as { id: string; name: string; size?: string; mimeType: string; trashed?: boolean; driveId?: string; appProperties?: Record<string, string> };
      if (f.appProperties?.[key] === value && !f.trashed && f.driveId === drive) return { id: f.id, name: f.name, size: Number(f.size ?? 0), mimeType: f.mimeType };
    } else if (r.status !== 404) throw await driveErr(r, "Looking up the upload");
  }
  for (const wait of [0, 1500, 3000, 5000]) {
    if (wait) await new Promise((res) => setTimeout(res, wait));
    const f = await findByAppProperty(key, value);
    if (f) return f;
  }
  return null;
}

/** A file's size in bytes (for answering ranges of a file the panel did not record). */
export async function fileSize(fileId: string): Promise<number> {
  const r = await gfetch(`${DRIVE}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=size`, { headers: await authHeaders() }, T_SMALL, { retry: true });
  if (!r.ok) throw await driveErr(r, "Reading the file");
  return Number(((await r.json()) as { size?: string }).size ?? 0);
}

/**
 * A Word / Excel / PowerPoint file as a PDF, made by Google itself: copy it as a
 * Google document (the conversion), export that as PDF, store the PDF, and delete
 * the converted copy for good. Returns the stored PDF. Google exports at most
 * 10 MB of PDF; a bigger document fails here and is offered as a download instead.
 */
export async function convertToPdf(fileId: string, googleType: string, name: string, parentId: string): Promise<{ id: string; size: number }> {
  const c = await gfetch(`${DRIVE}/files/${encodeURIComponent(fileId)}/copy?supportsAllDrives=true&fields=id`, { method: "POST", headers: await authHeaders({ "content-type": "application/json" }), body: JSON.stringify({ name: `${name} (converting)`, mimeType: googleType, parents: [parentId] }) }, T_CONVERT);
  if (!c.ok) throw await driveErr(c, "Converting the document");
  const copyId = ((await c.json()) as { id: string }).id;
  try {
    const e = await gfetch(`${DRIVE}/files/${encodeURIComponent(copyId)}/export?mimeType=application/pdf`, { headers: await authHeaders() }, T_CONVERT, { retry: true });
    if (!e.ok) throw await driveErr(e, "Making the preview");
    const pdf = new Uint8Array(await e.arrayBuffer());
    const id = await uploadBytes(`${name}.pdf`, "application/pdf", pdf, parentId);
    return { id, size: pdf.length };
  } finally {
    await deleteFile(copyId).catch(() => undefined);
  }
}

/** A server-side copy of a stored file (no bytes pass through the panel); returns the copy's id. */
export async function copyFile(fileId: string, name: string, parentId: string): Promise<string> {
  const r = await gfetch(`${DRIVE}/files/${encodeURIComponent(fileId)}/copy?supportsAllDrives=true&fields=id`, { method: "POST", headers: await authHeaders({ "content-type": "application/json" }), body: JSON.stringify({ name, parents: [parentId] }) }, T_CONVERT);
  if (!r.ok) throw await driveErr(r, "Copying the file");
  return ((await r.json()) as { id: string }).id;
}

/** Give one e-mail address read access; Google e-mails the invitation (with the message). Returns the permission id. */
export async function shareFile(fileId: string, email: string, message: string | null): Promise<string> {
  const q = new URLSearchParams({ supportsAllDrives: "true", sendNotificationEmail: "true", fields: "id" });
  if (message) q.set("emailMessage", message);
  const r = await gfetch(`${DRIVE}/files/${encodeURIComponent(fileId)}/permissions?${q}`, {
    method: "POST",
    headers: await authHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ role: "reader", type: "user", emailAddress: email }),
  }, T_SMALL);
  if (!r.ok) throw await driveErr(r, "Sharing");
  return ((await r.json()) as { id: string }).id;
}

export async function unshareFile(fileId: string, permissionId: string): Promise<void> {
  const r = await gfetch(`${DRIVE}/files/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(permissionId)}?supportsAllDrives=true`, { method: "DELETE", headers: await authHeaders() }, T_SMALL, { retry: true });
  if (!r.ok && r.status !== 404) throw await driveErr(r, "Removing access");
}
