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

describe("resolveMime: old Office files", () => {
  const OLE = bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0);
  it("accepts .doc / .xls / .ppt (OLE2 compound files)", () => {
    expect(resolveMime(OLE, "Spec.doc", "application/msword")).toBe("application/msword");
    expect(resolveMime(OLE, "Sheet.XLS", null)).toBe("application/vnd.ms-excel");
    expect(resolveMime(OLE, "Deck.ppt", null)).toBe("application/vnd.ms-powerpoint");
  });
  it("accepts RTF saved as .doc", () => {
    expect(resolveMime(bytes(...ascii("{\\rtf1\\ansi")), "Letter.doc", null)).toBe("application/msword");
  });
  it("refuses an OLE2 / RTF file under any other name", () => {
    expect(resolveMime(OLE, "thing.png", null)).toBeNull();
    expect(resolveMime(OLE, "noext", null)).toBeNull();
    expect(resolveMime(bytes(...ascii("{\\rtf1")), "a.png", null)).toBeNull();
    expect(resolveMime(bytes(...ascii("{\\rtf1")), "a.txt", null)).toBe("text/plain");
  });
  it("still refuses a .doc that isn't one", () => {
    expect(resolveMime(bytes(0x00, 0x01, 0x02, 0x03), "fake.doc", "application/msword")).toBeNull();
  });
});

describe("resolveMime: HTML reports", () => {
  it("accepts .html / .htm as text/html", () => {
    expect(resolveMime(bytes(...ascii("<!doctype html><script>1</script>")), "report.html", "text/html")).toBe("text/html");
    expect(resolveMime(bytes(...ascii("<html></html>")), "Report.HTM", null)).toBe("text/html");
  });
  it("refuses a binary file named .html", () => {
    expect(resolveMime(bytes(0x00, 0x01, 0x02), "x.html", "text/html")).toBeNull();
  });
});
