import type { Metadata } from "next";
import { headers } from "next/headers";
import { countView, liveClip } from "@/lib/clips";
import { clipLength } from "@/lib/clip-rules";
import { istDate } from "@/lib/time";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const c = await liveClip((await params).token);
  return { title: c?.title ?? "Shared clip", description: null, robots: { index: false, follow: false } };
}

/** One part of a recording, for anyone with the link: its title, the day and the clip. Nothing else. */
export default async function ClipPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const c = await liveClip(token);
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
    <main className="min-h-dvh bg-canvas px-4 py-8 sm:py-12">
      <div className="mx-auto max-w-3xl">
        <h1 className="break-words text-[22px] font-bold leading-tight tracking-[-0.02em] text-ink sm:text-[26px]">{c.title}</h1>
        <p className="mb-5 mt-1 text-[13.5px] text-ink-muted">
          {c.heldAt ? `${istDate(c.heldAt)}, ` : ""}
          {clipLength(c.seconds)}
        </p>
        {c.mime.startsWith("audio/") ? <audio src={src} controls preload="metadata" className="w-full" /> : <video src={src} controls playsInline preload="metadata" className="aspect-video w-full rounded-xl bg-black" />}
      </div>
    </main>
  );
}
