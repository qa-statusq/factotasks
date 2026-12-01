import { fetchWithin } from "./fetch-timeout";

/**
 * A teammate's profile photo from LinkedIn (044). The admin gives either the public
 * profile URL (linkedin.com/in/…) or the photo's own image address (media.licdn.com/…,
 * "Copy image address" on LinkedIn). The server reads it ONCE; the bytes are stored in
 * user_avatars and served from the panel, so browsers never load anything from LinkedIn.
 *
 * Only LinkedIn's own hosts are ever fetched — the URL is admin input, and a server that
 * fetches arbitrary addresses could be pointed at internal ones. Redirects are followed by
 * hand so every hop is checked against the same allow-list.
 */

export class PhotoError extends Error {}

const MAX_PAGE = 3 * 1024 * 1024;
const MAX_PHOTO = 1024 * 1024;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const isProfileHost = (h: string) => h === "linkedin.com" || h.endsWith(".linkedin.com");
const isPhotoHost = (h: string) => h === "media.licdn.com" || /^media[\w-]*\.licdn\.com$/.test(h);

export type LinkedInSource = { kind: "profile"; url: string } | { kind: "photo"; url: string };

/** Accepts a profile URL (any LinkedIn subdomain, with or without https://, query or trailing path)
 * or a media.licdn.com image address. Returns the canonical form to fetch and to store. */
export function parseLinkedInUrl(raw: unknown): LinkedInSource | null {
  let s = String(raw ?? "").trim();
  if (!s || s.length > 500) return null;
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (u.username || u.password || (u.port && u.port !== "443")) return null;
  if (isPhotoHost(host) && u.pathname.startsWith("/dms/image/")) return { kind: "photo", url: `https://${host}${u.pathname}${u.search}` };
  if (!isProfileHost(host)) return null;
  const m = u.pathname.match(/^\/(in|pub)\/([^/?#]+)/i);
  if (!m) return null;
  const slug = decodeURIComponent(m[2]);
  if (!slug || slug.length > 200 || /[\s/]/.test(slug)) return null;
  return { kind: "profile", url: `https://www.linkedin.com/in/${encodeURIComponent(slug)}/` };
}

/** GET with redirects followed by hand (max 4 hops), each hop re-checked against `allowed`. */
async function getChecked(url: string, allowed: (host: string) => boolean, accept: string): Promise<Response> {
  let next = url;
  for (let hop = 0; hop < 5; hop++) {
    const host = new URL(next).hostname.toLowerCase();
    if (new URL(next).protocol !== "https:" || !allowed(host)) throw new PhotoError("LinkedIn sent the request somewhere unexpected.");
    const r = await fetchWithin(next, { redirect: "manual", headers: { "user-agent": UA, accept, "accept-language": "en" } }, 10_000);
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get("location");
      await r.body?.cancel();
      if (!loc) break;
      next = new URL(loc, next).toString();
      continue;
    }
    return r;
  }
  throw new PhotoError("LinkedIn kept redirecting.");
}

/** Reads at most `max` bytes; more than that is an error (never buffers an unbounded body). */
async function readCapped(r: Response, max: number): Promise<Uint8Array> {
  const len = Number(r.headers.get("content-length") || 0);
  if (len > max) {
    await r.body?.cancel();
    throw new PhotoError("too large");
  }
  const reader = r.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new PhotoError("too large");
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** The real type from the first bytes — never the server's Content-Type. */
export function sniffImage(b: Uint8Array): "image/jpeg" | "image/png" | "image/webp" | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length > 12 && String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP") return "image/webp";
  return null;
}

const decodeEntities = (s: string) => s.replace(/&amp;/g, "&").replace(/&#x2F;/gi, "/").replace(/&#39;/g, "'").replace(/&quot;/g, '"');

/** The profile photo's address from the public profile page ("og:image"), or null when the page
 * shows no personal photo (LinkedIn's grey placeholder lives on static.licdn.com, not /dms/image/). */
export function photoUrlFromPage(html: string): string | null {
  const m =
    html.match(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:image["']/i);
  if (!m) return null;
  try {
    const u = new URL(decodeEntities(m[1]));
    return u.protocol === "https:" && isPhotoHost(u.hostname.toLowerCase()) && u.pathname.startsWith("/dms/image/") ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Fetches the photo. Throws PhotoError with a message an admin can act on. */
export async function fetchLinkedInPhoto(src: LinkedInSource): Promise<{ bytes: Uint8Array; mime: "image/jpeg" | "image/png" | "image/webp" }> {
  let photoUrl = src.url;
  if (src.kind === "profile") {
    let page: Response;
    try {
      page = await getChecked(src.url, isProfileHost, "text/html");
    } catch (e) {
      if (e instanceof PhotoError) throw e;
      throw new PhotoError("LinkedIn didn't answer. Try again, or paste the photo's image address instead.");
    }
    if (page.status === 404) {
      await page.body?.cancel();
      throw new PhotoError("That LinkedIn profile wasn't found. Check the URL.");
    }
    if (!page.ok) {
      await page.body?.cancel();
      throw new PhotoError("LinkedIn didn't share this profile publicly. Paste the photo's image address instead (right-click the photo on LinkedIn → Copy image address).");
    }
    let html: string;
    try {
      html = new TextDecoder().decode(await readCapped(page, MAX_PAGE));
    } catch {
      throw new PhotoError("LinkedIn's page couldn't be read. Paste the photo's image address instead.");
    }
    const found = photoUrlFromPage(html);
    if (!found) throw new PhotoError("This profile has no public photo. Paste the photo's image address instead (right-click the photo on LinkedIn → Copy image address).");
    photoUrl = found;
  }
  let img: Response;
  try {
    img = await getChecked(photoUrl, isPhotoHost, "image/*");
  } catch (e) {
    if (e instanceof PhotoError) throw e;
    throw new PhotoError("The photo didn't download. Try again.");
  }
  if (!img.ok) {
    await img.body?.cancel();
    throw new PhotoError(img.status === 403 || img.status === 410 ? "That image address has expired. Copy it again from LinkedIn." : "The photo didn't download. Try again.");
  }
  let bytes: Uint8Array;
  try {
    bytes = await readCapped(img, MAX_PHOTO);
  } catch {
    throw new PhotoError("That photo is larger than 1 MB.");
  }
  const mime = sniffImage(bytes);
  if (!mime) throw new PhotoError("That address isn't a photo.");
  return { bytes, mime };
}
