import type { Metadata } from "next";
import { headers } from "next/headers";
import { countView, liveClip } from "@/lib/clips";
import { clipLength } from "@/lib/clip-rules";
import { istDate } from "@/lib/time";
import { publicLimited } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const c = publicLimited(await headers(), "share", 240) ? null : await liveClip((await params).token);
  return { title: c?.title ?? "Shared clip", description: null, robots: { index: false, follow: false } };
}

/** One part of a recording (or all of it), for anyone with the link: the video, its title, the day. Nothing else. */
export default async function ClipPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const c = publicLimited(await headers(), "share", 240) ? null : await liveClip(token);
  if (!c) {
    return (
      <main className="grid min-h-dvh place-items-center bg-canvas px-6">
        <div className="max-w-sm text-center">
          <h1 className="text-[18px] font-semibold text-ink">This link isn&apos;t active</h1>
          <p className="mt-2 text-[13.5px] text-ink-muted">It may have ended or been switched off. Ask the person who shared it for a new one.</p>
        </div>
      </main>
    );
  }
  await countView(c, (await headers()).get("user-agent"));
  const src = `/share/clip/${token}/video`;
  return (
    <main className="min-h-dvh bg-canvas sm:px-4">
      <div className="mx-auto max-w-3xl pb-10 sm:pt-10">
        {c.mime.startsWith("audio/") ? (
          <div className="px-4 pt-6 sm:px-0">
            <audio src={src} controls preload="metadata" className="w-full" />
          </div>
        ) : (
          <video src={src} controls playsInline preload="metadata" className="aspect-video w-full bg-black sm:rounded-xl" />
        )}
        <div className="px-4 pt-4 sm:px-0">
          <h1 className="break-words text-[20px] font-bold leading-tight tracking-[-0.02em] text-ink sm:text-[24px]">{c.title}</h1>
          <p className="mt-1 text-[13.5px] text-ink-muted">{[c.heldAt ? istDate(c.heldAt) : "", c.seconds > 1 ? clipLength(c.seconds) : ""].filter(Boolean).join(", ")}</p>
        </div>
      </div>
    </main>
  );
}
