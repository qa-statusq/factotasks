"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { MeetingBanner } from "@/components/meeting-banner";
import { mutate, mutatePrefix } from "@/lib/client-cache";
import { deleteJson } from "@/lib/http";
import { IconUpload, IconTrash } from "@/components/ui/icons";
import type { MeetingSeries } from "@/lib/types";

const MAX = 5 * 1024 * 1024;

/**
 * (046) Series settings: the banner shown across the top of this series' meeting cards.
 * Preview first (the uploaded image, or the panel's default banner), then Upload / Replace / Remove.
 */
export function SeriesBannerField({ series }: { series: MeetingSeries }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<null | "up" | "rm">(null);
  // The new version shows at once, before the lists refetch.
  const [at, setAt] = useState<string | null | undefined>(undefined);
  const bannerAt = at === undefined ? (series.banner_at ?? null) : at;

  const refresh = () => {
    mutate("/api/meeting-series");
    mutatePrefix("/api/meetings");
  };

  async function upload(file: File) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return toast("Use a PNG, JPG or WebP image", "error");
    if (file.size > MAX) return toast("The banner must be under 5 MB", "error");
    setBusy("up");
    const fd = new FormData();
    fd.append("file", file, file.name);
    let res: Response | null = null;
    try {
      res = await fetch(`/api/meeting-series/${series.id}/banner`, { method: "PUT", body: fd, credentials: "same-origin" });
    } catch {
      res = null;
    }
    const data = (await res?.json().catch(() => null)) as { banner_at?: string; error?: string } | null;
    setBusy(null);
    if (!res?.ok || !data?.banner_at) return toast(data?.error || "Couldn't upload the banner", "error");
    setAt(data.banner_at);
    refresh();
    toast("Banner updated");
  }

  async function remove() {
    if (!(await confirm({ title: "Remove this banner?", message: "This series' meetings go back to the default banner.", confirmLabel: "Remove", tone: "danger" }))) return;
    setBusy("rm");
    const r = await deleteJson(`/api/meeting-series/${series.id}/banner`);
    setBusy(null);
    if (!r.ok) return toast(r.data?.error || "Couldn't remove the banner", "error");
    setAt(null);
    refresh();
    toast("Banner removed");
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="w-full max-w-md overflow-hidden rounded-xl border border-line">
        <MeetingBanner title={series.name} heldAt={new Date().toISOString()} series={{ id: series.id, name: series.name, color: series.color, banner_at: bannerAt }} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void upload(f);
          }}
        />
        <Button variant="secondary" size="sm" onClick={() => input.current?.click()} disabled={!!busy}>
          {busy === "up" ? <Spinner /> : <IconUpload size={14} />} {bannerAt ? "Replace banner" : "Upload banner"}
        </Button>
        {bannerAt && (
          <Button variant="danger" size="sm" onClick={remove} disabled={!!busy}>
            {busy === "rm" ? <Spinner /> : <IconTrash size={14} />} Remove
          </Button>
        )}
        <span className="text-[12px] text-ink-subtle">{bannerAt ? "Uploaded banner" : "Default banner, drawn from each meeting's name"}</span>
      </div>
    </div>
  );
}
