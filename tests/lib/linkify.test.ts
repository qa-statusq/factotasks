import { describe, expect, it } from "vitest";
import { linkName, splitText } from "@/lib/linkify";

describe("links in plain text", () => {
  it("finds web links and T-numbers, and keeps the sentence's punctuation out of the link", () => {
    expect(splitText("See https://a.test/x?y=1. It is T-12!")).toEqual([
      { kind: "text", text: "See " },
      { kind: "url", text: "https://a.test/x?y=1", href: "https://a.test/x?y=1" },
      { kind: "text", text: ". It is " },
      { kind: "task", text: "T-12" },
      { kind: "text", text: "!" },
    ]);
  });
  it("opens www. addresses over https", () => {
    expect(splitText("www.example.com/a")).toEqual([{ kind: "url", text: "www.example.com/a", href: "https://www.example.com/a" }]);
    expect(splitText("www. is not one")).toEqual([{ kind: "text", text: "www. is not one" }]);
  });
  it("never links other schemes", () => {
    expect(splitText("javascript:alert(1)").every((p) => p.kind === "text")).toBe(true);
  });
  it("loses no text", () => {
    const s = "a (https://x.test/p) @Asha, T-1\nwww.b.test, end";
    expect(splitText(s, ["@Asha"]).map((p) => p.text).join("")).toBe(s);
  });
  it("marks mentions, the longest name first, whole words only", () => {
    expect(splitText("@Asha K hi @Ashank", ["@Asha", "@Asha K"]).filter((p) => p.kind === "mark").map((p) => p.text)).toEqual(["@Asha K"]);
  });
  it("names long links", () => {
    expect(linkName("https://docs.google.com/document/d/1abc/edit?usp=sharing")).toBe("Google Doc");
    expect(linkName("https://example.com/")).toBe("example.com");
    expect(linkName("https://example.com/a/very/long/path/that/goes/on/and/on")).toBe("example.com");
  });
});
