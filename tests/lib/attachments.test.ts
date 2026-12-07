import { describe, expect, it } from "vitest";
import { resolveMime } from "@/lib/attachments";

const bytes = (...head: number[]) => new Uint8Array([...head, ...new Array(64).fill(1)]);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const WEBM = bytes(0x1a, 0x45, 0xdf, 0xa3);
const MP4 = bytes(0, 0, 0, 0x20, ...ascii("ftypM4A "));

describe("resolveMime: voice notes", () => {
  it("a WebM named .weba is a voice note (audio), named .webm a video", () => {
    expect(resolveMime(WEBM, "Voice note.weba", null)).toBe("audio/webm");
    expect(resolveMime(WEBM, "clip.webm", null)).toBe("video/webm");
  });
  it("Safari's MP4 recording named .m4a stays audio", () => {
    expect(resolveMime(MP4, "Voice note.m4a", null)).toBe("audio/mp4");
    expect(resolveMime(MP4, "clip.mp4", null)).toBe("video/mp4");
  });
  it("Ogg (Firefox) and MP3 with a tag are sniffed", () => {
    expect(resolveMime(bytes(...ascii("OggS")), "Voice note.ogg", null)).toBe("audio/ogg");
    expect(resolveMime(bytes(...ascii("ID3")), "song.mp3", null)).toBe("audio/mpeg");
  });
  it("a file merely NAMED like audio is still refused", () => {
    expect(resolveMime(bytes(0x00, 0x01, 0x02, 0x03), "fake.weba", "audio/webm")).toBeNull();
  });
});
