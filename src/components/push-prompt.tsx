"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/misc";
import { IconBell, IconX } from "@/components/ui/icons";
import { useToast } from "@/components/ui/toast";
import { useSession } from "@/components/providers/session-provider";
import { enablePush, pushConfigured, pushOptedOut, pushPromptSnoozed, pushSupported, snoozePushPrompt, syncPush } from "@/lib/push-client";

const noop = () => () => {};

/**
 * Keeps this device registered for notifications, and asks once where the
 * browser has never been asked.
 *  - Notifications already allowed here: the device is registered to the
 *    signed-in account silently (no prompt, no click) on every load.
 *  - Never asked on this device: a quiet one-line card at the top of the page
 *    offers to turn them on; "Not now" hides it for two weeks.
 *  - Blocked, unsupported, or turned off on Profile: nothing is shown.
 */
export function PushPrompt() {
  const { me } = useSession();
  const { toast } = useToast();
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const uid = me?.id ?? null;
  const pathname = usePathname();

  // Client-only facts, read without a mount effect (server render: hidden).
  const askable = useSyncExternalStore(
    noop,
    () => !!uid && pushSupported() && pushConfigured() && Notification.permission === "default" && !pushOptedOut(uid) && !pushPromptSnoozed(uid),
    () => false
  );

  useEffect(() => {
    if (uid) void syncPush(uid);
  }, [uid]);

  // Profile has its own switch for this; one offer per screen is enough.
  if (!uid || !askable || hidden || pathname === "/profile") return null;

  async function turnOn() {
    if (!uid || busy) return;
    setBusy(true);
    let err: string | null;
    try {
      err = await enablePush(uid);
    } catch {
      err = "Couldn't turn notifications on — try again from Profile.";
    } finally {
      setBusy(false);
    }
    if (err) {
      toast(err, "error");
      snoozePushPrompt(uid);
    } else toast("You'll get notifications on this device");
    setHidden(true);
  }

  return (
    // Phones: the button sits under the sentence, so the sentence keeps the full width.
    <div className="mb-5 flex items-start gap-3 rounded-xl border border-line bg-surface px-3.5 py-2.5 text-[13px] text-ink-muted animate-fade-in sm:items-center">
      <IconBell size={16} className="mt-0.5 shrink-0 text-ink-subtle sm:mt-0" />
      <div className="min-w-0 flex-1 sm:flex sm:items-center sm:gap-3">
        <p className="min-w-0 sm:flex-1">
          Get a notification on this device when something needs you<span className="hidden sm:inline"> — assignments, approvals, comments, due dates and releases</span>.
        </p>
        <Button size="sm" onClick={turnOn} disabled={busy} className="mt-2 shrink-0 sm:mt-0">
          {busy ? <Spinner /> : "Turn on"}
        </Button>
      </div>
      <button
        type="button"
        onClick={() => {
          snoozePushPrompt(uid);
          setHidden(true);
        }}
        className="shrink-0 rounded-md p-1 text-ink-subtle hover:bg-canvas hover:text-ink"
        aria-label="Not now"
        title="Not now"
      >
        <IconX size={15} />
      </button>
    </div>
  );
}
