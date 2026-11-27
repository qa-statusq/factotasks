/**
 * Text the database can store: no NUL / control characters (Postgres jsonb refuses "\u0000") and no
 * broken half-characters (an unpaired surrogate makes the JSON unreadable). AI answers occasionally
 * carry both; newlines and tabs are kept.
 */
export function safeText(s: string): string {
  return s.toWellFormed().replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}
