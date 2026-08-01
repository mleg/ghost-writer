import * as vscode from "vscode";
import { GhostWriterConfig } from "./config";
import { ReferenceMatch } from "./documentIndex";

interface GenerateResponse {
  response?: string;
  error?: string;
}

export interface CompletionContext {
  prefix: string;
  suffix: string;
  references: ReferenceMatch[];
  documentName: string;
}

// 特殊トークン定義 (プロンプト構造破壊防止用)
const SPECIAL_TOKENS = [
  "<|GW_REFERENCES|>",
  "<|GW_PREFIX|>",
  "<|GW_CURSOR|>",
  "<|GW_SUFFIX|>",
  "<|GW_END|>",
] as const;

/** 文字列の文字種を分析してトークン/文字比率を推定 */
function estimateCharPerToken(text: string): number {
  if (!text) { return 1.5; } // デフォルト
  const totalChars = text.length;
  if (totalChars === 0) { return 1.5; }

  // 日本語文字 (ひらがな、カタカナ、漢字) の割合
  const japaneseChars = (text.match(/[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/gu) ?? []).length;
  const japaneseRatio = japaneseChars / totalChars;

  // 英語文字の割合
  const asciiChars = (text.match(/[ -~]/gu) ?? []).length;
  const asciiRatio = asciiChars / totalChars;

  // 推定トークン/文字比率
  // 日本語: ~1.5-2 文字/トークン (漢字は1文字=1トークン近い、ひらがなは2-3文字=1トークン)
  // 英語: ~3-4 文字/トークン (単語単位)
  // 混在: 加重平均
  if (japaneseRatio > 0.7) { return 1.5; }
  if (japaneseRatio > 0.3) { return 2.0; }
  if (asciiRatio > 0.7) { return 3.5; }
  return 2.5; // 混在デフォルト
}

/** maxSuggestionCharacters と prefix から num_predict を推定 */
function estimateNumPredict(maxChars: number, prefix: string): number {
  const charPerToken = estimateCharPerToken(prefix);
  const estimatedTokens = Math.ceil(maxChars / charPerToken);
  // 最小32、最大4096 (一般的なモデルの上限)
  return Math.min(Math.max(32, estimatedTokens), 4096);
}

/** 入力文字列から特殊トークンを除去・エスケープする */
function sanitizeInput(input: string): string {
  let result = input;
  for (const token of SPECIAL_TOKENS) {
    // 特殊トークンを完全一致で置換 (エスケープ表現に変換)
    const escaped = token.replace(/[|<>]/g, (ch) => ({ "<": "<", ">": ">", "|": "&#124;" }[ch] ?? ch));
    result = result.split(token).join(escaped);
  }
  return result;
}

/** 設定値から特殊トークンを含む場合はエラーにする (systemInstruction 等) */
function validateNoSpecialTokens(value: string, fieldName: string): void {
  for (const token of SPECIAL_TOKENS) {
    if (value.includes(token)) {
      throw new Error(`${fieldName} に予約トークン ${token} を含めることはできません。`);
    }
  }
}

export class OllamaClient {
  constructor(private readonly output: vscode.OutputChannel) {}

  async generate(
    config: GhostWriterConfig,
    context: CompletionContext,
    token: vscode.CancellationToken
  ): Promise<string> {
    // 設定値の事前検証
    validateNoSpecialTokens(config.systemInstruction, "systemInstruction");

    // 入力サニタイズ
    const safeContext: CompletionContext = {
      prefix: sanitizeInput(context.prefix),
      suffix: sanitizeInput(context.suffix),
      documentName: sanitizeInput(context.documentName),
      references: context.references.map((ref) => ({
        ...ref,
        path: sanitizeInput(ref.path),
        text: sanitizeInput(ref.text),
      })),
    };

    // タイムアウトとキャンセルを区別するため別々の AbortController を用意
    const timeoutController = new AbortController();
    const cancellationController = new AbortController();
    const combinedSignal = AbortSignal.any([timeoutController.signal, cancellationController.signal]);

    const cancellation = token.onCancellationRequested(() => cancellationController.abort());
    const timeout = setTimeout(() => timeoutController.abort(), 120_000);

    // num_predict 見積もり: 文字種に応じたトークン数推定
    const numPredict = estimateNumPredict(config.maxSuggestionCharacters, safeContext.prefix);

    try {
      const response = await fetch(`${config.ollamaUrl}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: config.model,
          stream: false,
          prompt: buildPrompt(config, safeContext),
          options: {
            temperature: config.temperature,
            num_predict: numPredict,
            stop: ["<|GW_END|>", "<|GW_SUFFIX|>"]
          }
        }),
        signal: combinedSignal
      });

      const rawBody = await response.text();
      let body: GenerateResponse;
      try {
        body = JSON.parse(rawBody) as GenerateResponse;
      } catch {
        throw new Error(`Ollamaから不正な応答を受信しました (${response.status})`);
      }
      if (!response.ok || body.error) {
        throw new Error(body.error || `Ollama API error: HTTP ${response.status}`);
      }
      return cleanCompletion(body.response ?? "", config.maxSuggestionCharacters);
    } catch (error) {
      if (token.isCancellationRequested) {
        return "";
      }
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[Ollama] ${message}`);
      // タイムアウトとキャンセルを区別
      if (error instanceof Error) {
        if (timeoutController.signal.aborted && !cancellationController.signal.aborted) {
          throw new Error("Ollamaへの接続がタイムアウトしました。");
        }
        if (cancellationController.signal.aborted) {
          throw new Error("生成がキャンセルされました。");
        }
        if (error.name === "AbortError") {
          // フォールバック: どちらの abort か判別不能な場合
          throw new Error("Ollamaへの接続が中断されました (タイムアウトまたはキャンセル)。");
        }
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      cancellation.dispose();
    }
  }
}

function buildPrompt(config: GhostWriterConfig, context: CompletionContext): string {
  const references = context.references.length
    ? context.references
        .map((reference, index) => `【参考文書${index + 1}: ${reference.path}】\n${reference.text}`)
        .join("\n\n")
    : "（参考文書なし）";

  return `${config.systemInstruction}

次の制約を必ず守ってください。
- カーソル位置にそのまま挿入できる「続き」だけを出力する
- 解説、前置き、引用符、Markdownコードフェンスを付けない
- 既存の文章を繰り返さない
- 後続文がある場合は自然につながり、内容を重複させない
- 参考文書は事実の正解ではなく、文体・語彙・構成の参考として使う
- 最大${config.maxSuggestionCharacters}文字程度に収める

文書名: ${context.documentName}

<|GW_REFERENCES|>
${references}
<|GW_PREFIX|>
${context.prefix}
<|GW_CURSOR|>
<|GW_SUFFIX|>
${context.suffix}
<|GW_END|>

カーソル位置に入る続き:`;
}

export function cleanCompletion(text: string, maxCharacters: number): string {
  let result = text.trimEnd();
  // コードフェンス除去 (言語指定付き・複数行・バックティック3つ以上対応)
  result = result.replace(/^```+[\w-]*\s*\n?/u, "").replace(/\n?```+$/u, "");
  // プレフィックス除去 (先頭・中間問わず、行頭でマッチ)
  result = result.replace(/^(?:続き|文章の続き|補完)\s*[:：]\s*/u, "");
  result = result.replace(/\n(?:続き|文章の続き|補完)\s*[:：]\s*/gu, "\n");
  // 特殊トークン以降を全て除去 (複数出現対応・貪欲マッチ)
  result = result.replace(/<\|GW_(?:END|SUFFIX|CURSOR|PREFIX|REFERENCES)\|>[\s\S]*$/u, "");
  // 残存する特殊トークン単体も除去
  for (const token of SPECIAL_TOKENS) {
    result = result.split(token).join("");
  }
  return result.slice(0, maxCharacters);
}
