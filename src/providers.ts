import * as vscode from "vscode";
import { GhostWriterConfig, ProviderType } from "./config";
import { ReferenceMatch } from "./documentIndex";

/** プロバイダ共通の生成オプション */
export interface GenerateOptions {
  prompt: string;
  temperature: number;
  maxTokens: number;
  maxCharacters: number;
  stopSequences?: string[];
  signal: AbortSignal;
}

/** プロバイダ共通の生成結果 */
export interface GenerateResult {
  text: string;
  finishReason: "stop" | "length" | "cancelled" | "error";
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
}

/** ストリーミング用コールバック */
export type StreamCallback = (chunk: string, isComplete: boolean) => void;

/** プロバイダ基底インターフェース */
export interface IProvider {
  readonly name: ProviderType;
  readonly supportsStreaming: boolean;
  readonly models: string[];

  /** 単発生成 */
  generate(options: GenerateOptions): Promise<GenerateResult>;

  /** ストリーミング生成 */
  stream?(options: GenerateOptions, onChunk: StreamCallback): Promise<GenerateResult>;

  /** モデル一覧取得 */
  listModels?(): Promise<string[]>;

  /** 接続テスト */
  testConnection(): Promise<{ ok: boolean; error?: string }>;
}

/** プロンプト構築用コンテキスト */
export interface PromptContext {
  prefix: string;
  suffix: string;
  references: ReferenceMatch[];
  documentName: string;
  systemInstruction: string;
  maxSuggestionCharacters: number;
}

const RESERVED_PROMPT_TOKENS = [
  "<|GW_REFERENCES|>",
  "<|GW_PREFIX|>",
  "<|GW_CURSOR|>",
  "<|GW_SUFFIX|>",
  "<|GW_END|>"
] as const;

function escapeReservedPromptTokens(text: string): string {
  return RESERVED_PROMPT_TOKENS.reduce(
    (escaped, token) => escaped.split(token).join(token.replaceAll("|", "&#124;")),
    text
  );
}

/** プロンプト構築関数 */
export function buildPrompt(context: PromptContext): string {
  const { prefix, suffix, references, documentName, systemInstruction, maxSuggestionCharacters } = context;

  const referencesText = references.length
    ? references
        .map((ref, i) => `[Reference document ${i + 1}: ${escapeReservedPromptTokens(ref.path)}]\n${escapeReservedPromptTokens(ref.text)}`)
        .join("\n\n")
    : "(no reference documents)";

  return `${escapeReservedPromptTokens(systemInstruction)}

Follow these rules:
- Output only the continuation that can be inserted directly at the cursor.
- Do not add explanations, prefaces, quotation marks, or Markdown code fences.
- Do not repeat text that is already written.
- If text follows the cursor, continue naturally without duplicating it.
- Replace the ▌ marker with your continuation. Do not output the marker.
- If the text before ▌ ends with a letter or digit and the continuation starts a new word, begin with a single space.
- Use reference documents as examples of style and vocabulary, not as factual answers.
- Keep the continuation under about ${maxSuggestionCharacters} characters.

Document: ${escapeReservedPromptTokens(documentName)}

<|GW_REFERENCES|>
${referencesText}
<|GW_PREFIX|>
${escapeReservedPromptTokens(prefix)}▌
<|GW_CURSOR|>
<|GW_SUFFIX|>
${escapeReservedPromptTokens(suffix)}
<|GW_END|>

Continuation at the cursor:`;
}

/** 生成結果の後処理 */
export function cleanCompletion(text: string, maxCharacters: number): string {
  let result = text.trimEnd();

  // コードフェンス除去 (言語指定付き・複数行・バックティック3つ以上対応)
  result = result.replace(new RegExp("^```+[\\w-]*\\s*\\n?"), "").replace(new RegExp("\\n?```+$"), "");

  // プレフィックス除去 (先頭・中間問わず、行頭でマッチ)
  const label = "(?:続き|文章の続き|補完|continuation|completion|here is the continuation|here's the continuation)";
  result = result.replace(new RegExp(`^${label}\\s*[:：]\\s*`, "i"), "");
  result = result.replace(new RegExp(`\\n${label}\\s*[:：]\\s*`, "gi"), "\n");

  // 特殊トークン以降を全て除去 (複数出現対応・貪欲マッチ)
  result = result.replace(new RegExp("<\\|GW_(?:END|SUFFIX|CURSOR|PREFIX|REFERENCES)\\|>[\\s\\S]*$"), "");

  // 残存する特殊トークン単体も除去
  const specialTokens = [
    "<|GW_REFERENCES|>",
    "<|GW_PREFIX|>",
    "<|GW_CURSOR|>",
    "<|GW_SUFFIX|>",
    "<|GW_END|>"
  ];
  for (const token of specialTokens) {
    result = result.split(token).join("");
  }
  // Remove the cursor marker if the model echoed it.
  result = result.split("▌").join("");

  return result.slice(0, maxCharacters);
}

/** トークン数推定 (文字種ベース) */
export function estimateTokens(text: string): number {
  if (!text) { return 0; }
  const totalChars = text.length;
  if (totalChars === 0) { return 0; }

  // 日本語文字 (ひらがな、カタカナ、漢字) の割合
  const japaneseRegex = new RegExp("[\\u3040-\\u309F\\u30A0-\\u30FF\\u4E00-\\u9FFF]", "gu");
  const japaneseChars = (text.match(japaneseRegex) ?? []).length;
  const japaneseRatio = japaneseChars / totalChars;

  // ASCII文字の割合
  const asciiRegex = new RegExp("[ -~]", "gu");
  const asciiChars = (text.match(asciiRegex) ?? []).length;
  const asciiRatio = asciiChars / totalChars;

  // 推定文字/トークン比率
  let charsPerToken: number;
  if (japaneseRatio > 0.7) { charsPerToken = 1.5; }
  else if (japaneseRatio > 0.3) { charsPerToken = 2.0; }
  else if (asciiRatio > 0.7) { charsPerToken = 3.5; }
  else { charsPerToken = 2.5; }

  return Math.ceil(totalChars / charsPerToken);
}

/** maxSuggestionCharacters から num_predict (maxTokens) を推定 */
export function estimateMaxTokens(maxChars: number, prefix: string): number {
  const tokensPerCharacter = estimateTokens(prefix) / Math.max(1, prefix.length);
  const estimatedTokens = Math.ceil(maxChars * (tokensPerCharacter || 0.4));
  // 最小32、最大4096 (一般的なモデルの上限)
  return Math.min(Math.max(32, estimatedTokens), 4096);
}

/** プロバイダファクトリ */
export async function createProvider(config: GhostWriterConfig, output: vscode.OutputChannel): Promise<IProvider> {
  switch (config.provider) {
    case "ollama":
      return new OllamaProvider(config, output);
    case "openrouter":
      return new OpenRouterProvider(config, output);
    default:
      throw new Error(`Unknown provider: ${config.provider}`);
  }
}

/** Ollama プロバイダ実装 */
export class OllamaProvider implements IProvider {
  readonly name: ProviderType = "ollama";
  readonly supportsStreaming = true;
  readonly models: string[] = [];

  constructor(
    private readonly config: GhostWriterConfig,
    private readonly output: vscode.OutputChannel
  ) {}

  async generate(options: GenerateOptions): Promise<GenerateResult> {
    const controller = new AbortController();
    const combinedSignal = AbortSignal.any([options.signal, controller.signal]);
    const timeout = setTimeout(() => controller.abort(), 120_000);

    try {
      const response = await fetch(`${this.config.ollamaUrl}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.config.model,
          stream: false,
          prompt: options.prompt,
          options: {
            temperature: options.temperature,
            num_predict: options.maxTokens,
            stop: options.stopSequences
          }
        }),
        signal: combinedSignal
      });

      const rawBody = await response.text();
      let body: { response?: string; error?: string; eval_count?: number; prompt_eval_count?: number };
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new Error(`Received an invalid response from Ollama (${response.status})`);
      }

      if (!response.ok || body.error) {
        throw new Error(body.error || `Ollama API error: HTTP ${response.status}`);
      }

       const text = cleanCompletion(body.response ?? "", options.maxCharacters);
      return {
        text,
        finishReason: "stop",
        usage: body.eval_count && body.prompt_eval_count
          ? { promptTokens: body.prompt_eval_count, completionTokens: body.eval_count, totalTokens: body.prompt_eval_count + body.eval_count }
          : undefined
      };
    } catch (error) {
      if (options.signal.aborted) { return { text: "", finishReason: "cancelled" }; }
      if (controller.signal.aborted) { throw new Error("Timed out connecting to Ollama (120s)"); }
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[Ollama] ${message}`);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async stream(options: GenerateOptions, onChunk: StreamCallback): Promise<GenerateResult> {
    const controller = new AbortController();
    const combinedSignal = AbortSignal.any([options.signal, controller.signal]);
    const timeout = setTimeout(() => controller.abort(), 120_000);

    try {
      const response = await fetch(`${this.config.ollamaUrl}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.config.model,
          stream: true,
          prompt: options.prompt,
          options: {
            temperature: options.temperature,
            num_predict: options.maxTokens,
            stop: options.stopSequences
          }
        }),
        signal: combinedSignal
      });

      if (!response.ok || !response.body) {
        throw new Error(`Ollama API error: HTTP ${response.status}`);
      }

      let fullText = "";
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) { break; }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.trim()) { continue; }
          try {
            const data = JSON.parse(line);
            if (data.response) {
              fullText += data.response;
              onChunk(data.response, false);
            }
            if (data.done) {
              onChunk("", true);
               const cleaned = cleanCompletion(fullText, options.maxCharacters);
              return {
                text: cleaned,
                finishReason: "stop",
                usage: data.eval_count && data.prompt_eval_count
                  ? { promptTokens: data.prompt_eval_count, completionTokens: data.eval_count, totalTokens: data.prompt_eval_count + data.eval_count }
                  : undefined
              };
            }
          } catch {
            // パースエラーは無視
          }
        }
      }

       const cleaned = cleanCompletion(fullText, options.maxCharacters);
      return { text: cleaned, finishReason: "stop" };
    } catch (error) {
      if (options.signal.aborted) { return { text: "", finishReason: "cancelled" }; }
      if (controller.signal.aborted) { throw new Error("Timed out connecting to Ollama (120s)"); }
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[Ollama Stream] ${message}`);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async listModels(): Promise<string[]> {
    try {
      const response = await fetch(`${this.config.ollamaUrl}/api/tags`, {
        signal: AbortSignal.timeout(15_000)
      });
      if (!response.ok) { return []; }
      const data = await response.json();
      return (data.models ?? []).map((m: { name: string }) => m.name);
    } catch {
      return [];
    }
  }

  async testConnection(): Promise<{ ok: boolean; error?: string }> {
    try {
      const response = await fetch(`${this.config.ollamaUrl}/api/version`, { signal: AbortSignal.timeout(5000) });
      if (response.ok) { return { ok: true }; }
      return { ok: false, error: `HTTP ${response.status}` };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
}

/** OpenRouter プロバイダ実装 */
export class OpenRouterProvider implements IProvider {
  readonly name: ProviderType = "openrouter";
  readonly supportsStreaming = true;
  readonly models: string[] = [];

  constructor(
    private readonly config: GhostWriterConfig,
    private readonly output: vscode.OutputChannel
  ) {}

  private getHeaders(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${this.config.openrouterApiKey}`,
      "HTTP-Referer": "https://github.com/tetsuji16/ghost-writer",
      "X-Title": "Ghost Writer for VS Code"
    };
  }

  async generate(options: GenerateOptions): Promise<GenerateResult> {
    const controller = new AbortController();
    const combinedSignal = AbortSignal.any([options.signal, controller.signal]);
    const timeout = setTimeout(() => controller.abort(), 120_000);

    try {
      const response = await fetch(`${this.config.openrouterUrl}/chat/completions`, {
        method: "POST",
        headers: this.getHeaders(),
        redirect: "error",
        body: JSON.stringify({
          model: this.config.model,
          stream: false,
          messages: [
            { role: "system", content: "You are a helpful writing assistant." },
            { role: "user", content: options.prompt }
          ],
          temperature: options.temperature,
          max_tokens: options.maxTokens,
          stop: options.stopSequences
        }),
        signal: combinedSignal
      });

      const rawBody = await response.text();
      let body: { choices?: Array<{ message?: { content?: string }; finish_reason?: string }>; error?: { message: string }; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } };
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new Error(`Received an invalid response from OpenRouter (${response.status})`);
      }

      if (!response.ok || body.error) {
        throw new Error(body.error?.message || `OpenRouter API error: HTTP ${response.status}`);
      }

       const text = cleanCompletion(body.choices?.[0]?.message?.content ?? "", options.maxCharacters);
      const finishReason = body.choices?.[0]?.finish_reason === "length" ? "length" : "stop";

      return {
        text,
        finishReason,
        usage: body.usage
          ? { promptTokens: body.usage.prompt_tokens, completionTokens: body.usage.completion_tokens, totalTokens: body.usage.total_tokens }
          : undefined
      };
    } catch (error) {
      if (options.signal.aborted) { return { text: "", finishReason: "cancelled" }; }
      if (controller.signal.aborted) { throw new Error("Timed out connecting to OpenRouter (120s)"); }
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[OpenRouter] ${message}`);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async stream(options: GenerateOptions, onChunk: StreamCallback): Promise<GenerateResult> {
    const controller = new AbortController();
    const combinedSignal = AbortSignal.any([options.signal, controller.signal]);
    const timeout = setTimeout(() => controller.abort(), 120_000);

    try {
      const response = await fetch(`${this.config.openrouterUrl}/chat/completions`, {
        method: "POST",
        headers: this.getHeaders(),
        redirect: "error",
        body: JSON.stringify({
          model: this.config.model,
          stream: true,
          messages: [
            { role: "system", content: "You are a helpful writing assistant." },
            { role: "user", content: options.prompt }
          ],
          temperature: options.temperature,
          max_tokens: options.maxTokens,
          stop: options.stopSequences
        }),
        signal: combinedSignal
      });

      if (!response.ok || !response.body) {
        throw new Error(`OpenRouter API error: HTTP ${response.status}`);
      }

      let fullText = "";
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) { break; }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith("data: ")) { continue; }
          const dataStr = trimmed.slice(6);
          if (dataStr === "[DONE]") {
            onChunk("", true);
             const cleaned = cleanCompletion(fullText, options.maxCharacters);
            return { text: cleaned, finishReason: "stop" };
          }
          try {
            const data = JSON.parse(dataStr);
            const delta = data.choices?.[0]?.delta?.content;
            if (delta) {
              fullText += delta;
              onChunk(delta, false);
            }
            if (data.choices?.[0]?.finish_reason) {
              onChunk("", true);
               const cleaned = cleanCompletion(fullText, options.maxCharacters);
              return {
                text: cleaned,
                finishReason: data.choices[0].finish_reason === "length" ? "length" : "stop"
              };
            }
          } catch {
            // パースエラーは無視
          }
        }
      }

       const cleaned = cleanCompletion(fullText, options.maxCharacters);
      return { text: cleaned, finishReason: "stop" };
    } catch (error) {
      if (options.signal.aborted) { return { text: "", finishReason: "cancelled" }; }
      if (controller.signal.aborted) { throw new Error("Timed out connecting to OpenRouter (120s)"); }
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[OpenRouter Stream] ${message}`);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async listModels(): Promise<string[]> {
    if (!this.config.openrouterApiKey) { return []; }
    try {
      const response = await fetch(`${this.config.openrouterUrl}/models`, {
        headers: this.getHeaders(),
        redirect: "error",
        signal: AbortSignal.timeout(15_000)
      });
      if (!response.ok) { return []; }
      const data = await response.json();
      return (data.data ?? []).map((m: { id: string }) => m.id);
    } catch {
      return [];
    }
  }

  async testConnection(): Promise<{ ok: boolean; error?: string }> {
    if (!this.config.openrouterApiKey) {
      return { ok: false, error: "No API key is configured." };
    }
    try {
      const response = await fetch(`${this.config.openrouterUrl}/auth/key`, {
        headers: this.getHeaders(),
        redirect: "error",
        signal: AbortSignal.timeout(5000)
      });
      if (response.ok) { return { ok: true }; }
      return { ok: false, error: `HTTP ${response.status}` };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
}
