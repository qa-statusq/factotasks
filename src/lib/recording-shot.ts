/**
 * One picture of a recording at a given second, for its card in chat. The video is opened only as far as
 * that picture needs and let go again; two at a time, kept for the visit. null = this browser couldn't
 * (some phones load nothing before a press): the card then shows a plain dark tile.
 */
const kept = new Map<string, Promise<string | null>>();
const waiting: (() => void)[] = [];
let busy = 0;

export function recordingShot(id: string, at: number): Promise<string | null> {
  const key = `${id}:${at}`;
  let p = kept.get(key);
  if (!p) {
    if (kept.size >= 80) kept.delete(kept.keys().next().value!);
    p = turn().then(() => draw(id, at)).finally(() => {
      busy--;
      waiting.shift()?.();
    });
    kept.set(key, p);
  }
  return p;
}

function turn(): Promise<void> {
  if (busy < 2) {
    busy++;
    return Promise.resolve();
  }
  return new Promise((go) =>
    waiting.push(() => {
      busy++;
      go();
    })
  );
}

function draw(id: string, at: number): Promise<string | null> {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    let over = false;
    const end = (shot: string | null) => {
      if (over) return;
      over = true;
      window.clearTimeout(timer);
      v.removeAttribute("src");
      v.load();
      resolve(shot);
    };
    const timer = window.setTimeout(() => end(null), 20_000);
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.onloadedmetadata = () => (v.currentTime = Math.max(0.1, at));
    v.onerror = () => end(null);
    v.onseeked = () => {
      try {
        const w = 600;
        const c = document.createElement("canvas");
        c.width = w;
        c.height = Math.round((w * (v.videoHeight || 9)) / (v.videoWidth || 16));
        c.getContext("2d")!.drawImage(v, 0, 0, c.width, c.height);
        end(c.toDataURL("image/jpeg", 0.72));
      } catch {
        end(null);
      }
    };
    v.src = `/api/recordings/${id}/stream`;
  });
}
