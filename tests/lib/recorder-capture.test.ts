import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildCapture } from "@/lib/recorder/capture";

// A tiny stand-in for the browser's audio graph and media tracks.
class FakeTrack {
  readyState = "live";
  kind = "audio";
  label = "";
  constructor(public id: string) {}
  stop = vi.fn(() => {
    this.readyState = "ended";
  });
  getSettings() {
    return { groupId: this.id };
  }
}
class FakeStream {
  constructor(public tracks: FakeTrack[] = []) {}
  getTracks() {
    return this.tracks;
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === "audio");
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === "video");
  }
}
const connections: [string, string][] = [];
class Node {
  constructor(public name: string) {}
  connect(to: Node) {
    connections.push([this.name, to.name]);
  }
  disconnect = vi.fn(() => {
    for (let i = connections.length - 1; i >= 0; i--) if (connections[i][0] === this.name) connections.splice(i, 1);
  });
}
const mixed = new FakeTrack("mixed");
class FakeCtx {
  resume = () => Promise.resolve();
  close = () => Promise.resolve();
  createMediaStreamDestination() {
    return Object.assign(new Node("dest"), { stream: new FakeStream([mixed]) });
  }
  createMediaStreamSource(s: FakeStream) {
    return new Node(`src:${s.tracks[0].id}`);
  }
  createAnalyser() {
    return Object.assign(new Node("meter"), { fftSize: 0, smoothingTimeConstant: 0 });
  }
}

beforeEach(() => {
  connections.length = 0;
  vi.stubGlobal("AudioContext", FakeCtx);
  vi.stubGlobal("MediaStream", FakeStream);
  vi.stubGlobal("MediaRecorder", { isTypeSupported: () => true });
});

describe("recording keeps its sound when the microphone is unplugged and plugged back in", () => {
  it("records the mixer's track (which never ends), even with the mic alone", () => {
    const mic = new FakeTrack("usb-mic");
    const cap = buildCapture("audio", null, new FakeStream([mic]) as unknown as MediaStream);
    expect(cap.stream.getAudioTracks()[0]).toBe(mixed);
    expect(connections).toContainEqual(["src:usb-mic", "dest"]);
  });

  it("swapMic plugs the new mic into the same recording and lets go of the old one", () => {
    const old = new FakeTrack("usb-mic");
    const cap = buildCapture("audio", null, new FakeStream([old]) as unknown as MediaStream);
    old.readyState = "ended"; // unplugged
    const again = new FakeTrack("usb-mic-again");
    expect(cap.swapMic(new FakeStream([again]) as unknown as MediaStream)).toBe(true);
    expect(cap.micTrack).toBe(again as unknown as MediaStreamTrack);
    expect(connections).toContainEqual(["src:usb-mic-again", "dest"]);
    expect(connections).not.toContainEqual(["src:usb-mic", "dest"]);
    expect(cap.stream.getAudioTracks()[0]).toBe(mixed); // the recorder's track is unchanged
  });

  it("after release nothing is swapped in and the new mic is turned off", () => {
    const cap = buildCapture("audio", null, new FakeStream([new FakeTrack("a")]) as unknown as MediaStream);
    cap.release();
    const late = new FakeTrack("b");
    expect(cap.swapMic(new FakeStream([late]) as unknown as MediaStream)).toBe(false);
    expect(late.stop).toHaveBeenCalled();
  });
});
