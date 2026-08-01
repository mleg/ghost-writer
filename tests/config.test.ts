import { beforeEach, describe, expect, it, vi } from "vitest";

const mockConfig = vi.hoisted(() => ({ values: new Map<string, unknown>() }));

vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: () => ({
      get: (key: string) => mockConfig.values.get(key)
    })
  }
}));

import { getConfig } from "../src/config.js";

describe("provider endpoint validation", () => {
  beforeEach(() => mockConfig.values.clear());

  it.each([
    "file:///tmp/ollama",
    "ftp://127.0.0.1:11434",
    "http://user:secret@127.0.0.1:11434",
    "not a URL"
  ])("rejects unsafe Ollama URL %s", (url) => {
    mockConfig.values.set("ollamaUrl", url);
    expect(getConfig().ollamaUrl).toBe("http://127.0.0.1:11434");
  });

  it("accepts an HTTP(S) Ollama endpoint without credentials", () => {
    mockConfig.values.set("ollamaUrl", "https://ollama.example.test:8443/base/");
    expect(getConfig().ollamaUrl).toBe("https://ollama.example.test:8443/base");
  });
});
