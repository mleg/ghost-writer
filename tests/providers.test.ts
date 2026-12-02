import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({}));

import { buildPrompt, cleanCompletion } from "../src/providers.js";

const baseContext = {
  prefix: "The meeting is scheduled for ",
  suffix: "",
  references: [],
  documentName: "notes.md",
  systemInstruction: "You are a writing assistant.",
  maxSuggestionCharacters: 200
};

describe("buildPrompt", () => {
  it("uses English instructions", () => {
    const prompt = buildPrompt(baseContext);
    expect(prompt).toContain("Follow these rules:");
    expect(prompt).toContain("Replace the ▌ marker");
    expect(prompt).toContain("Continuation at the cursor:");
    expect(prompt).toContain("Document: notes.md");
    expect(prompt).toContain("The meeting is scheduled for ▌");
    expect(prompt).not.toMatch(/[\u3040-\u30ff\u4e00-\u9fff]/u);
  });

  it("labels reference documents in English", () => {
    const prompt = buildPrompt({
      ...baseContext,
      references: [{ path: "samples/style.md", text: "Sample prose." } as never]
    });
    expect(prompt).toContain("[Reference document 1: samples/style.md]");
    expect(prompt).toContain("Sample prose.");
  });
});

describe("cleanCompletion", () => {
  it.each([
    ["Continuation: next words", "next words"],
    ["Here is the continuation: next words", "next words"],
    ["Completion: next words", "next words"],
    ["続き: next words", "next words"]
  ])("strips the label from %j", (input, expected) => {
    expect(cleanCompletion(input, 200)).toBe(expected);
  });

  it("removes an echoed cursor marker", () => {
    expect(cleanCompletion("▌next words", 200)).toBe("next words");
  });
});
