/**
 * What a NEW password must be (existing ones keep working). Shared by the forms and the server.
 * Length matters most; the rest refuses what attackers try first: common passwords, plain runs,
 * and the person's own name or address.
 */
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;
export const PASSWORD_HINT = `At least ${PASSWORD_MIN} characters`;

const COMMON = ["password", "passw0rd", "p@ssword", "p@ssw0rd", "qwerty", "qwertyuiop", "asdfghjkl", "zxcvbnm", "letmein", "welcome", "iloveyou", "admin", "administrator", "changeme", "default", "secret", "abc", "abcd", "test", "india", "krishna", "ganesh", "jaishreeram", "sairam", "factohr", "factotasks", "versionsystems", "company"];

/** A run such as 1234567890, abcdefghij or aaaaaaaaaa (up or down). */
function isRun(s: string): boolean {
  for (const step of [0, 1, -1]) {
    let ok = true;
    for (let i = 1; i < s.length && ok; i++) {
      const d = s.charCodeAt(i) - s.charCodeAt(i - 1);
      ok = d === step || (step === 1 && s[i - 1] === "9" && s[i] === "0");
    }
    if (ok) return true;
  }
  return false;
}

/** What is wrong with a new password, or null when it is fine. `own` = the person's address and names. */
export function passwordProblem(pw: string, own: (string | null | undefined)[] = []): string | null {
  if (pw.length < PASSWORD_MIN) return `Password must be at least ${PASSWORD_MIN} characters`;
  if (pw.length > PASSWORD_MAX) return "Password is too long";
  const low = pw.toLowerCase();
  // What is left once digits and signs around a word are taken off ("Password@123" → "password").
  const core = low.replace(/^[\d\W_]+|[\d\W_]+$/g, "");
  if (new Set(low).size < 5 || isRun(low) || COMMON.includes(core) || COMMON.includes(low)) return "That password is too easy to guess. Try a few unrelated words";
  for (const o of own) {
    const word = (o ?? "").toLowerCase().split("@")[0].trim();
    if (word.length >= 3 && core === word) return "Don't use your own name or email as the password";
  }
  return null;
}
