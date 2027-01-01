import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepAwake } from "@/lib/recorder/keep-awake";
import { isMine } from "@/lib/recorder/local-copy";

describe("the screen stays on while recording", () => {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  let locks: (EventTarget & { released: boolean; release: () => Promise<void> })[];
  let allowed: boolean;
  const settle = () => vi.advanceTimersByTimeAsync(600);
  beforeEach(() => {
    vi.useFakeTimers();
    locks = [];
    allowed = true;
    doc.visibilityState = "visible";
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("navigator", {
      wakeLock: {
        request: async () => {
          if (!allowed) throw new Error("NotAllowedError");
          const l = Object.assign(new EventTarget(), {
            released: false,
            release: async () => {
              l.released = true;
              l.dispatchEvent(new Event("release"));
            },
          });
          locks.push(l);
          return l;
        },
      },
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const show = (v: string) => {
    doc.visibilityState = v;
    doc.dispatchEvent(new Event("visibilitychange"));
  };

  it("taken at the start, again after the page was hidden, and let go at the end", async () => {
    const said: boolean[] = [];
    const end = keepAwake((h) => void said.push(h));
    await settle();
    expect(locks.length).toBe(1);
    show("hidden");
    await locks[0].release(); // the system drops it
    await settle();
    expect(locks.length).toBe(1);
    show("visible");
    await settle();
    expect(locks.length).toBe(2);
    expect(said).toEqual([true, true]);
    end();
    await settle();
    expect(locks[1].released).toBe(true);
    expect(locks.length).toBe(2);
  });
  it("says so when the device refuses it (battery saver)", async () => {
    const said: boolean[] = [];
    const end = keepAwake((h) => void said.push(h));
    await settle();
    allowed = false;
    await locks[0].release();
    await settle();
    expect(said).toEqual([true, false]);
    end();
  });
});

it("a copy left on a shared computer is only sent by the person who recorded it", () => {
  expect(isMine({ uid: "a" }, "a")).toBe(true);
  expect(isMine({ uid: "a" }, "b")).toBe(false);
  expect(isMine({ uid: "" }, "")).toBe(false);
});
