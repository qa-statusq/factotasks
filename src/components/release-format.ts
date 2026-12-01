import { fmtYmd } from "@/lib/time";

/** A release / due day as "12 Mar 2026" (empty for none). */
export const prettyDate = (ymd: string | null | undefined) => (ymd ? fmtYmd(ymd, { year: true }) : "");
