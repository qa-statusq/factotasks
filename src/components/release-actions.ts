import type { useToast } from "@/components/ui/toast";
import { mutate, mutatePrefix, mutateWhere, revalidatePrefix } from "@/lib/client-cache";
import type { Release } from "@/lib/types";

/** Paint a fresh release into every cached list/detail immediately (optimistic),
 * then let the lists revalidate in the background. */
export function applyRelease(rel: Release) {
  mutateWhere("/api/releases", (data) => {
    const d = data as { releases?: Release[]; release?: Release } | null;
    if (!d) return undefined;
    if (Array.isArray(d.releases)) return { ...d, releases: d.releases.map((x) => (x.id === rel.id ? rel : x)) };
    if (d.release?.id === rel.id) return { ...d, release: rel };
    return undefined;
  });
  revalidatePrefix("/api/releases");
  mutate("/api/apps");
  mutate("/api/dashboard");
  if (rel.app_id) mutate(`/api/apps/${rel.app_id}`);
  mutatePrefix("/api/tasks");
  mutate("/api/notifications?limit=1");
}

/** Invalidate everything a release change can be painted on. */
export function invalidateReleases(appId?: string) {
  mutatePrefix("/api/releases");
  mutatePrefix("/api/tasks");
  mutate("/api/apps");
  mutate("/api/dashboard");
  mutate("/api/notifications?limit=1");
  if (appId) mutate(`/api/apps/${appId}`);
}

/** What a save that ships the version did, as one toast. */
export function reportSave(toast: ReturnType<typeof useToast>["toast"], res: { mode?: string; closed?: number; asked?: number; skipped?: string[]; kept?: string[]; pending?: boolean; tasks_requested?: boolean } | null, version: string, fallback: string) {
  // A member's new version waits for an admin: nothing is created until they approve.
  if (res?.pending) {
    toast(`v${version} sent for approval`, "info", "An admin will review it with its tasks. It appears in the releases once approved.");
    return;
  }
  // A member changed the task list: that part waits; the other changes (version name, code…) are saved.
  if (res?.tasks_requested) {
    toast(`v${version} — task changes sent for approval`, "info", res.mode === "requested" ? "Marking it released waits for an admin too." : "Your other changes are saved. The task list changes once an admin approves.");
    return;
  }
  // A member unticked a task that already shipped in this version: only an admin can take it out.
  if (res?.kept?.length) {
    toast(`v${version} saved`, "info", `Still in this version (already shipped — only an admin can remove it): ${res.kept.join(", ")}.`);
    return;
  }
  // Tasks a member added to a version that is already out: they wait for an admin.
  if (res?.asked || res?.skipped?.length) {
    const parts = [
      res.asked ? `${res.asked} task${res.asked === 1 ? "" : "s"} sent to an admin for approval — ${res.asked === 1 ? "it is" : "they are"} marked done once approved.` : "",
      res.skipped?.length ? `Not added (already waiting for approval): ${res.skipped.join(", ")}.` : "",
    ].filter(Boolean);
    toast(res.asked ? `v${version} — sent for approval` : `v${version} saved`, "info", parts.join(" "));
    return;
  }
  if (res?.mode === "requested") toast(`v${version} sent for approval`, "info", "An admin will confirm the release; its open tasks are closed at that moment.");
  else if (res?.mode === "applied") toast(`v${version} released`, "success", res.closed ? `${res.closed} task${res.closed === 1 ? "" : "s"} marked done.` : undefined);
  else toast(fallback);
}
