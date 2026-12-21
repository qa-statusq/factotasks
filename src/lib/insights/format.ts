/** Number formats for Insights (Indian grouping), shared by the server's findings and the pages. */

export const inNum = (x: number, d = 0) => x.toLocaleString("en-IN", { maximumFractionDigits: d, minimumFractionDigits: d });

/** ₹ with every digit: ₹4,34,482 / −₹6,42,812. */
export const rupees = (x: number) => (x < 0 ? "−₹" : "₹") + inNum(Math.abs(Math.round(x)));

/** ₹ short: ₹7.93L / ₹70.9K / ₹521. */
export function rupeesShort(x: number): string {
  const a = Math.abs(x);
  const s = x < 0 ? "−" : "";
  if (a >= 1e7) return `${s}₹${(a / 1e7).toFixed(2)}Cr`;
  if (a >= 1e5) return `${s}₹${(a / 1e5).toFixed(2)}L`;
  if (a >= 1e3) return `${s}₹${(a / 1e3).toFixed(1)}K`;
  return `${s}₹${Math.round(a)}`;
}

/** Signed with a real minus: +12.5 / −3.0. */
export const signed = (x: number, d = 0) => (x >= 0 ? "+" : "−") + Math.abs(x).toFixed(d);

/** % change from b to a, null when b is 0. */
export const pctChange = (a: number, b: number): number | null => (b ? ((a - b) / Math.abs(b)) * 100 : null);

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "2026-12-20" → "20 Dec". */
export const dayLabel = (d: string) => `${+d.slice(8, 10)} ${MON[+d.slice(5, 7) - 1]}`;
/** "2026-12" → "Dec" / "December 2026". */
export const monShort = (ym: string) => MON[+ym.slice(5, 7) - 1];
export const monthLong = (ym: string, year = true) => `${MONTH[+ym.slice(5, 7) - 1]}${year ? ` ${ym.slice(0, 4)}` : ""}`;

/** A window as people say it: "1–20 Dec", "December" (a whole month), "28 Nov – 4 Dec". */
export function rangeLabel([a, b]: [string, string]): string {
  const lastDay = new Date(Date.UTC(+a.slice(0, 4), +a.slice(5, 7), 0)).getUTCDate();
  if (a.slice(0, 7) === b.slice(0, 7)) {
    if (+a.slice(8) === 1 && +b.slice(8) === lastDay) return MONTH[+a.slice(5, 7) - 1];
    if (a === b) return dayLabel(a);
    return `${+a.slice(8)}–${+b.slice(8)} ${MON[+a.slice(5, 7) - 1]}`;
  }
  return `${dayLabel(a)} – ${dayLabel(b)}`;
}
