import { describe, it, expect } from "vitest";
import { parseLinkedInUrl, photoUrlFromPage, sniffImage } from "@/lib/linkedin-photo";

describe("parseLinkedInUrl", () => {
  it("accepts profile URLs in every common shape and canonicalises them", () => {
    for (const s of [
      "https://www.linkedin.com/in/jane-doe/",
      "https://www.linkedin.com/in/jane-doe",
      "linkedin.com/in/jane-doe",
      "http://in.linkedin.com/in/jane-doe?originalSubdomain=in",
      "https://www.linkedin.com/in/jane-doe/details/experience/",
      "  www.linkedin.com/in/jane-doe  ",
    ]) {
      expect(parseLinkedInUrl(s)).toEqual({ kind: "profile", url: "https://www.linkedin.com/in/jane-doe/" });
    }
  });

  it("accepts a LinkedIn photo's own image address", () => {
    const u = "https://media.licdn.com/dms/image/v2/ABC/profile-displayphoto-shrink_200_200/0/1?e=1&v=beta&t=x";
    expect(parseLinkedInUrl(u)).toEqual({ kind: "photo", url: u });
  });

  it("refuses anything that is not LinkedIn (the server must never fetch arbitrary addresses)", () => {
    for (const s of [
      "",
      null,
      "https://evil.com/in/jane",
      "https://linkedin.com.evil.com/in/jane",
      "https://evillinkedin.com/in/jane",
      "http://169.254.169.254/latest/meta-data",
      "http://localhost:3000/in/jane",
      "https://user:pw@www.linkedin.com/in/jane",
      "https://www.linkedin.com:8443/in/jane",
      "https://www.linkedin.com/company/acme",
      "https://www.linkedin.com/feed/",
      "https://static.licdn.com/aero-v1/sc/h/ghost.png",
      "https://media.licdn.com/other/path.jpg",
      "javascript:alert(1)",
      "https://www.linkedin.com/in/" + "a".repeat(600),
    ]) {
      expect(parseLinkedInUrl(s)).toBeNull();
    }
  });
});

describe("photoUrlFromPage", () => {
  it("reads og:image (HTML entities decoded)", () => {
    const html = `<meta property="og:image" content="https://media.licdn.com/dms/image/v2/D56/profile-displayphoto-shrink_200_200/B56/0/17?e=2147483647&amp;v=beta&amp;t=abc">`;
    expect(photoUrlFromPage(html)).toBe("https://media.licdn.com/dms/image/v2/D56/profile-displayphoto-shrink_200_200/B56/0/17?e=2147483647&v=beta&t=abc");
  });
  it("reads it with the attributes in either order", () => {
    expect(photoUrlFromPage(`<meta content="https://media.licdn.com/dms/image/x" property="og:image" />`)).toBe("https://media.licdn.com/dms/image/x");
  });
  it("treats LinkedIn's grey placeholder, other hosts and no tag as no photo", () => {
    expect(photoUrlFromPage(`<meta property="og:image" content="https://static.licdn.com/aero-v1/sc/h/ghost">`)).toBeNull();
    expect(photoUrlFromPage(`<meta property="og:image" content="https://evil.com/dms/image/x">`)).toBeNull();
    expect(photoUrlFromPage(`<meta property="og:image" content="http://media.licdn.com/dms/image/x">`)).toBeNull();
    expect(photoUrlFromPage(`<html></html>`)).toBeNull();
  });
});

describe("sniffImage", () => {
  it("knows JPEG, PNG and WebP by their bytes", () => {
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0]))).toBe("image/jpeg");
    expect(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe("image/png");
    expect(sniffImage(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
  });
  it("refuses everything else (an HTML page, SVG, empty)", () => {
    expect(sniffImage(new TextEncoder().encode("<!doctype html><html>"))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });
});
