"use client";

import { useCachedFetch } from "./client-cache";

/**
 * Profile photos (044): who has one, from the team directory every screen already caches
 * (/api/users) — so no aggregate payload had to change shape, and a new photo shows
 * everywhere as soon as the directory is refreshed. The photo URL carries the version,
 * so the browser caches each photo for good and a replaced one is simply a new URL.
 */
interface Dir {
  users: { id: string; email?: string; avatar_v?: number | null }[];
}
interface Lookup {
  byId: Map<string, number>;
  byEmail: Map<string, string>;
}
const built = new WeakMap<object, Lookup>();

function lookupOf(d: Dir | undefined): Lookup | null {
  if (!d?.users) return null;
  let l = built.get(d);
  if (!l) {
    l = { byId: new Map(), byEmail: new Map() };
    for (const u of d.users) {
      if (!u.avatar_v) continue;
      l.byId.set(u.id, u.avatar_v);
      if (u.email) l.byEmail.set(u.email.toLowerCase(), u.id);
    }
    built.set(d, l);
  }
  return l;
}

/** The photo URL for a person (matched by id, else by e-mail), or null → initials. */
export function useAvatarSrc(p: { id?: string | null; email?: string | null } | null | undefined): string | null {
  const { data } = useCachedFetch<Dir>("/api/users");
  const l = lookupOf(data);
  if (!l || !p) return null;
  const id = (p.id && l.byId.has(p.id) ? p.id : null) ?? (p.email ? l.byEmail.get(p.email.toLowerCase()) ?? null : null);
  if (!id) return null;
  return `/api/users/${id}/avatar?v=${l.byId.get(id)}`;
}
