import { describe, expect, it } from "vitest";
import { splitSuggestion } from "../src/suggestionChunks.js";

describe("splitSuggestion", () => {
  it("splits long Japanese output at sentence boundaries", () => {
    const chunks = splitSuggestion("最初の文です。次の文です。さらに続く文です。", 20);
    expect(chunks).toEqual(["最初の文です。次の文です。", "さらに続く文です。"]);
  });

  it("keeps each chunk within the configured length when no boundary exists", () => {
    const chunks = splitSuggestion("a".repeat(25), 10);
    expect(chunks).toEqual(["a".repeat(20), "a".repeat(5)]);
  });
});
