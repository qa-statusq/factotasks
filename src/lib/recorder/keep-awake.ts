/**
 * Keeps the screen on while a meeting is recorded (Screen Wake Lock, as video calls do). A phone that turns its
 * screen off soon pauses or closes the web app behind it, and with it the microphone; no web page can prevent
 * that, so the screen must not go off. The lock is dropped by the system whenever the page is hidden and is
 * taken again when it is back in front.
 */
export function keepAwake(onState: (held: boolean) => void): () => void {
  let over = false;
  let asking = false;
  let lock: WakeLockSentinel | null = null;
  const take = async () => {
    if (over || asking || document.visibilityState !== "visible" || (lock && !lock.released)) return;
    asking = true;
    try {
      if (!("wakeLock" in navigator)) throw new Error("unsupported");
      const l = await navigator.wakeLock.request("screen");
      if (over) return void l.release().catch(() => undefined);
      lock = l;
      onState(true);
      // Taken away while the page is still in front (low battery): ask again, and say so if that fails.
      l.addEventListener("release", () => window.setTimeout(() => void take(), 500));
    } catch {
      if (!over && document.visibilityState === "visible") onState(false);
    } finally {
      asking = false;
    }
  };
  const back = () => void take();
  document.addEventListener("visibilitychange", back);
  void take();
  return () => {
    over = true;
    document.removeEventListener("visibilitychange", back);
    void lock?.release().catch(() => undefined);
  };
}
