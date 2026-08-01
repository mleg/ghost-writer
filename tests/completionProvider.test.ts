import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => {
  class Position {
    constructor(public line: number, public character: number) {}
    isEqual(other: Position): boolean {
      return this.line === other.line && this.character === other.character;
    }
  }
  class Range {
    constructor(public start: Position, public end: Position) {}
  }
  class InlineCompletionItem {
    constructor(public insertText: string, public range: Range) {}
  }
  return { Position, Range, InlineCompletionItem };
});

import * as vscode from "vscode";
import { WritingCompletionProvider } from "../src/completionProvider.js";
import { DocumentIndex } from "../src/documentIndex.js";
import type { GhostWriterConfig } from "../src/config.js";
import type { GenerateOptions, GenerateResult, IProvider } from "../src/providers.js";

const config: GhostWriterConfig = {
  enabled: true,
  provider: "ollama",
  ollamaUrl: "http://127.0.0.1:11434",
  openrouterApiKey: "",
  openrouterUrl: "https://openrouter.ai/api/v1",
  model: "test",
  languageIds: ["plaintext"],
  predictionFileExtensions: [],
  styleDirectory: "",
  fileExtensions: [".txt"],
  maxReferenceFiles: 10,
  maxFileSizeBytes: 1024,
  maxIndexSizeBytes: 1024,
  contextCharacters: 4000,
  maxSuggestionCharacters: 500,
  inlineSuggestionCharacters: 80,
  temperature: 0.5,
  debounceMs: 0,
  systemInstruction: "continue",
  triggerKind: "inline",
  personas: [],
  activePersonaId: "default",
  enableCache: false,
  cacheTtlMs: 1000,
  debug: false
};

interface DeferredCall {
  options: GenerateOptions;
  resolve: (result: GenerateResult) => void;
}

function createHarness() {
  const calls: DeferredCall[] = [];
  const client: IProvider = {
    name: "ollama",
    supportsStreaming: false,
    models: [],
    generate: (options) => new Promise((resolve) => calls.push({ options, resolve })),
    testConnection: async () => ({ ok: true })
  };
  const provider = new WritingCompletionProvider(
    client,
    new DocumentIndex(),
    { appendLine: vi.fn() } as unknown as vscode.OutputChannel,
    () => config
  );
  const document = {
    uri: { toString: () => "file:///document.txt" },
    fileName: "document.txt",
    languageId: "plaintext",
    version: 1,
    text: "first text",
    getText() { return this.text; },
    offsetAt(position: vscode.Position) { return position.character; }
  };
  const token = { isCancellationRequested: false } as vscode.CancellationToken;
  return { calls, document, provider, token };
}

describe("WritingCompletionProvider request lifecycle", () => {
  beforeEach(() => vi.clearAllMocks());

  it("does not let an old request clear the replacement request controller", async () => {
    const { calls, document, provider, token } = createHarness();
    const first = provider.provideInlineCompletionItems(
      document as unknown as vscode.TextDocument,
      new vscode.Position(0, document.text.length),
      {} as vscode.InlineCompletionContext,
      token
    );

    document.version = 2;
    document.text = "second text";
    const second = provider.provideInlineCompletionItems(
      document as unknown as vscode.TextDocument,
      new vscode.Position(0, document.text.length),
      {} as vscode.InlineCompletionContext,
      token
    );
    expect(calls[0].options.signal.aborted).toBe(true);

    calls[0].resolve({ text: "stale", finishReason: "stop" });
    await first;

    document.version = 3;
    document.text = "third text";
    const third = provider.provideInlineCompletionItems(
      document as unknown as vscode.TextDocument,
      new vscode.Position(0, document.text.length),
      {} as vscode.InlineCompletionContext,
      token
    );
    expect(calls[1].options.signal.aborted).toBe(true);

    calls[1].resolve({ text: "also stale", finishReason: "stop" });
    calls[2].resolve({ text: "fresh", finishReason: "stop" });
    await expect(second).resolves.toEqual([]);
    await expect(third).resolves.toHaveLength(1);
  });

  it("discards a result when the document changed during generation", async () => {
    const { calls, document, provider, token } = createHarness();
    const pending = provider.provideInlineCompletionItems(
      document as unknown as vscode.TextDocument,
      new vscode.Position(0, document.text.length),
      {} as vscode.InlineCompletionContext,
      token
    );

    document.version += 1;
    document.text += " changed";
    calls[0].resolve({ text: "stale", finishReason: "stop" });

    await expect(pending).resolves.toEqual([]);
  });
});
