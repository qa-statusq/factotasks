import { NextRequest, NextResponse } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { safeEqual } from "@/lib/password";
import { runStoreCheck } from "@/lib/store-check";
import { createScheduledMeetings } from "@/lib/meeting-schedule";
import { advanceIdle, indexOldTopics } from "@/lib/transcript/run";
import { withErrors } from "@/lib/api";
import { runWeeklyDigest, type DigestResult } from "@/lib/app-digest";
import { retryReleaseMails } from "@/lib/release-mail";
import { removeEndedClips } from "@/lib/clips";
import { runStorageCleanup, type CleanupRunResult } from "@/lib/storage-cleanup";
import { runStandup, type StandupRunResult } from "@/lib/standup";
import { runStoreQuality, type SyncResult } from "@/lib/store-quality";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Store check, called by cron-job.org every 30 minutes with `Authorization:
 * Bearer <CRON_SECRET>` (see DEPLOY.md). A version that isn't released yet but
 * is already live on Google Play / the App Store is marked released, dated when
 * the store published it. With no version pending, no store is contacted.
 * It also creates a repeating meeting the day before it is held (lib/meeting-schedule), and moves
 * on recording action items nobody's open tab is working on (lib/transcript/run advanceIdle), and on
 * Friday evening posts each app's weekly digest in its group chat, once a week (lib/app-digest).
 * `?dry=1` reports what it would do and changes nothing; `?dry=1&digest=1` also previews the
 * digest messages on any day.
 */
async function handleGET(req: NextRequest) {
  const started = Date.now();
  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!process.env.CRON_SECRET || !safeEqual(token, process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const dryRun = req.nextUrl.searchParams.get("dry") === "1";
  if (!dryRun) {
    // One run at a time: a scheduler retry must not release (and announce) a version twice.
    const { data: lease } = await getSupabase().rpc("cron_lease", { p_name: "store-check", p_ttl_sec: 600 });
    if (lease === false) return NextResponse.json({ ok: true, skipped: "another run is in progress" });
  }
  try {
    // Repeating meetings: the one due tomorrow is created on the first run of its eve (cheap when none is due).
    const meetings = dryRun ? null : await createScheduledMeetings().catch((e) => {
      console.error("[cron] scheduled meetings:", e);
      return null;
    });
    // Action items left with no tab to drive them: a few units each, in parallel with the store check.
    // With no action items to move, the spare time fills in the time index of older recordings (a few parts
    // a run) — only with enough of this request's 300 s left, so the digest below always gets its turn.
    let topicParts = 0;
    const [result, transcriptUnits] = await Promise.all([
      runStoreCheck({ dryRun }),
      dryRun
        ? Promise.resolve(0)
        : advanceIdle()
            .catch((e) => {
              console.error("[cron] action items:", e);
              return 0;
            })
            .then(async (n) => {
              const left = started + 240_000 - Date.now();
              if (!n && left > 120_000) topicParts = await indexOldTopics(4, left).catch((e) => (console.error("[cron] recording topics:", e), 0));
              return n;
            }),
    ]);
    // Standup (when turned on): ask at 10:00, post in the app groups at 11:30, once a day each.
    const standup: StandupRunResult | null = await runStandup({ dryRun }).catch((e) => (console.error("[cron] standup:", e), null));
    // Store reviews and Android vitals (from 08:00 IST, each app about once a day), within the time left.
    const quality: SyncResult[] | null = await runStoreQuality({ dryRun, until: Math.min(started + 200_000, Date.now() + 90_000) }).catch((e) => (console.error("[cron] store quality:", e), null));
    // After the store check, so a version it just marked released is in this week's digest.
    const digest: DigestResult | null = await runWeeklyDigest({ dryRun, force: req.nextUrl.searchParams.get("digest") === "1" }).catch((e) => {
      console.error("[cron] weekly digest:", e);
      return null;
    });
    // Storage cleanup (Settings -> Storage): once a night between 01:00 and 07:00 IST, only when turned on.
    const storage: CleanupRunResult | null = dryRun ? null : await runStorageCleanup(Math.min(Date.now() + 90_000, started + 200_000)).catch((e) => (console.error("[cron] storage cleanup:", e), null));
    // Public clips whose link ended or was turned off: their files go.
    const clipsRemoved = dryRun ? 0 : await removeEndedClips().catch((e) => (console.error("[cron] public clips:", e), 0));
    // Release emails that failed or never went out (a crash after the release) — retried here.
    const releaseMails = dryRun ? 0 : await retryReleaseMails(started + 290_000).catch((e) => (console.error("[cron] release emails:", e), 0));
    return NextResponse.json({ ok: true, dryRun, ...result, meetings_created: meetings?.created.length ?? 0, transcript_units: transcriptUnits, topic_parts: topicParts, digest, release_mails: releaseMails, storage, clips_removed: clipsRemoved, standup, quality });
  } catch (e) {
    console.error("[cron] store check:", e);
    return NextResponse.json({ error: "Store check failed" }, { status: 500 });
  }
}

export const GET = withErrors(handleGET);
