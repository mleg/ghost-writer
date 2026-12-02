import { beforeEach, describe, expect, it, vi } from "vitest";

const mockConfig = vi.hoisted(() => ({ values: new Map<string, unknown>() }));

vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: () => ({
      get: (key: string) => mockConfig.values.get(key)
    })
  }
}));

import { getConfig, isLoopbackOpenRouterUrl } from "../src/config.js";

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

describe("OpenRouter endpoint validation", () => {
  beforeEach(() => mockConfig.values.clear());

  it("accepts the official endpoint and strips trailing slashes", () => {
    mockConfig.values.set("openrouterUrl", "https://openrouter.ai/api/v1/");
    expect(getConfig().openrouterUrl).toBe("https://openrouter.ai/api/v1");
  });

  it.each([
    "http://127.0.0.1:4000/v1",
    "http://localhost:4000/v1",
    "http://[::1]:4000/v1"
  ])("accepts a loopback proxy %s", (url) => {
    mockConfig.values.set("openrouterUrl", url);
    expect(getConfig().openrouterUrl).toBe(url);
  });

  it.each([
    "http://example.com/v1",
    "http://user:secret@127.0.0.1:4000/v1",
    "ftp://127.0.0.1:4000/v1"
  ])("rejects a non-loopback or credentialed URL %s", (url) => {
    mockConfig.values.set("openrouterUrl", url);
    expect(getConfig().openrouterUrl).toBe("https://openrouter.ai/api/v1");
  });
});

describe("isLoopbackOpenRouterUrl", () => {
  it.each([
    "http://127.0.0.1:4000/v1",
    "https://localhost:4000/v1",
    "http://[::1]:4000/v1"
  ])("is true for %s", (url) => {
    expect(isLoopbackOpenRouterUrl(url)).toBe(true);
  });

  it.each([
    "https://openrouter.ai/api/v1",
    "http://example.com/v1",
    "http://user:secret@127.0.0.1:4000/v1",
    "not a URL"
  ])("is false for %s", (url) => {
    expect(isLoopbackOpenRouterUrl(url)).toBe(false);
  });
});
