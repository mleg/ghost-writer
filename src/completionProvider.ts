import * as vscode from "vscode";
import { GhostWriterConfig, isPredictionEnabledForDocument } from "./config";
import { DocumentIndex } from "./documentIndex";
import { IProvider, GenerateOptions, GenerateResult, PromptContext, buildPrompt, estimateMaxTokens } from "./providers";
import { splitSuggestion } from "./suggestionChunks";

/** キャッシュエントリ */
interface CacheEntry {
  suggestions: string[];
  timestamp: number;
}

/** 提案生成状態 */
interface GenerationState {
  currentSuggestions: vscode.InlineCompletionItem[];
  currentIndex: number;
  abortController: AbortController | null;
}

interface PendingSuggestion {
  documentUri: string;
  expectedOffset: number;
  expectedTextBeforeCursor: string;
  chunks: string[];
}

export class WritingCompletionProvider implements vscode.InlineCompletionItemProvider {
  private generation = 0;
  private provider: IProvider | null = null;
  private state: GenerationState = {
    currentSuggestions: [],
    currentIndex: 0,
    abortController: null
  };
  private cache = new Map<string, CacheEntry>();
  private cacheHits = 0;
  private cacheMisses = 0;
  private debouncedDocumentVersions = new Map<string, number>();
  private pendingSuggestion: PendingSuggestion | undefined;

  constructor(
    private client: IProvider,
    private readonly index: DocumentIndex,
    private readonly output: vscode.OutputChannel,
    private readonly getConfig: (resource?: vscode.Uri) => GhostWriterConfig,
    private readonly onGenerationError?: (message: string) => void,
    private readonly isTemporarilyPaused: () => boolean = () => false
  ) {}

  async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken
  ): Promise<vscode.InlineCompletionItem[]> {
    const config = this.getConfig(document.uri);

    if (
      !config.enabled ||
      this.isTemporarilyPaused() ||
      !isPredictionEnabledForDocument(config, document)
    ) {
      return [];
    }

    const offset = document.offsetAt(position);
    const allText = document.getText();
    const pendingChunk = this.takePendingSuggestion(document, position, allText, offset);
    if (pendingChunk) {
      const suggestion = new vscode.InlineCompletionItem(pendingChunk, new vscode.Range(position, position));
      this.state.currentSuggestions = [suggestion];
      this.state.currentIndex = 0;
      this.output.appendLine("[Completion] Offering the next pre-generated continuation.");
      return [suggestion];
    }

    // トリガー種別に応じたフィルタリング
    if (!this.shouldTrigger(config, document, position, context)) {
      return [];
    }

    const currentGeneration = ++this.generation;
    // Any new request invalidates the document snapshot used by the previous request,
    // even when this invocation later exits through a local/debounce fast path.
    this.cancelCurrentGeneration();
    const documentVersion = document.version;
    const prefix = allText.slice(Math.max(0, offset - config.contextCharacters), offset);
    const suffix = allText.slice(offset, offset + Math.floor(config.contextCharacters / 2));

    // プレフィックスが短すぎる場合はスキップ
    if (prefix.trim().length < 3) {
      return [];
    }

    // 参照文書の辞書で補完できる単語・定型句は即時に返す。
    // この経路ではLLMへリクエストしないため、待ち時間もトークン消費も発生しない。
    const localCompletions = this.index.completeLocally(prefix);
    if (localCompletions.length > 0) {
      const suggestions = localCompletions.map(
        (text) => new vscode.InlineCompletionItem(text, new vscode.Range(position, position))
      );
      this.state.currentSuggestions = suggestions;
      this.state.currentIndex = 0;
      this.output.appendLine(`[Local] Offering ${suggestions.length} dictionary completion(s).`);
      return suggestions;
    }

    // debounceモードはextension側のタイマーから明示的に起動する。
    // ここで待機すると、VS Codeが要求をキャンセルして候補が出ないことがある。
    if (config.triggerKind === "debounce" && !this.consumeDebouncedDocumentVersion(document)) {
      return [];
    }
    if (token.isCancellationRequested || currentGeneration !== this.generation) {
      return [];
    }

    // キャッシュチェック
    const cacheKey = this.getCacheKey(document, position, prefix, suffix, config);
    if (config.enableCache) {
      const cached = this.cache.get(cacheKey);
      if (cached && Date.now() - cached.timestamp < config.cacheTtlMs) {
        this.cacheHits++;
        this.output.appendLine(`[Cache] Hit (${this.cacheHits}h/${this.cacheMisses}m)`);
        const suggestions = cached.suggestions.map(
          (text) => new vscode.InlineCompletionItem(text, new vscode.Range(position, position))
        );
        this.state.currentSuggestions = suggestions;
        this.state.currentIndex = 0;
        return suggestions;
      }
    }
    this.cacheMisses++;

    const abortController = new AbortController();
    this.state.abortController = abortController;

    try {
      if (config.debug) {
        this.output.appendLine(`[Debug] Requesting ${config.provider} model '${config.model}'`);
      }
      // 複数提案の生成
      const suggestions = await this.generateSuggestions(config, prefix, suffix, document, position, abortController.signal, token);

      if (
        token.isCancellationRequested ||
        currentGeneration !== this.generation ||
        document.version !== documentVersion
      ) {
        return [];
      }

      this.state.currentSuggestions = suggestions;
      this.state.currentIndex = 0;

      if (config.debug && suggestions.length === 0) {
        this.output.appendLine("[Debug] The provider returned no completion text.");
      }

      // キャッシュ保存
      if (config.enableCache && suggestions.length > 0) {
        this.cache.set(cacheKey, {
          suggestions: suggestions.map((item) => typeof item.insertText === "string" ? item.insertText : item.insertText.value),
          timestamp: Date.now()
        });
        // キャッシュサイズ制限 (最大100エントリ)
        if (this.cache.size > 100) {
          const firstKey = this.cache.keys().next().value;
          if (firstKey) { this.cache.delete(firstKey); }
        }
      }

      return suggestions;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[Completion] ${message}`);
      this.onGenerationError?.(message);
      return [];
    } finally {
      // A cancelled request may finish after its replacement has started. It must
      // never clear the replacement's controller.
      if (this.state.abortController === abortController) {
        this.state.abortController = null;
      }
    }
  }

  /** 次の提案を取得 */
  async provideNextInlineCompletionItem(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): Promise<vscode.InlineCompletionItem | null> {
    const config = this.getConfig(document.uri);
    if (this.state.currentIndex < this.state.currentSuggestions.length - 1) {
      this.state.currentIndex++;
      return this.state.currentSuggestions[this.state.currentIndex];
    }
    // 新しい提案を生成
    const suggestions = await this.provideInlineCompletionItems(document, position, {} as vscode.InlineCompletionContext, token);
    if (suggestions.length > 0) {
      this.state.currentIndex = 0;
      return suggestions[0];
    }
    return null;
  }

  /** 前の提案を取得 */
  async providePreviousInlineCompletionItem(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): Promise<vscode.InlineCompletionItem | null> {
    if (this.state.currentIndex > 0) {
      this.state.currentIndex--;
      return this.state.currentSuggestions[this.state.currentIndex];
    }
    return null;
  }

  /** 複数提案を生成 */
  private async generateSuggestions(
    config: GhostWriterConfig,
    prefix: string,
    suffix: string,
    document: vscode.TextDocument,
    position: vscode.Position,
    abortSignal: AbortSignal,
    token: vscode.CancellationToken
  ): Promise<vscode.InlineCompletionItem[]> {
    const suggestions: vscode.InlineCompletionItem[] = [];
    const maxSuggestions = 1;

    for (let i = 0; i < maxSuggestions; i++) {
      if (abortSignal.aborted || token.isCancellationRequested) { break; }

      // 多様性のため temperature を少しずつ変える
      const variedTemp = Math.min(1.0, config.temperature + (i * 0.1));

      const promptContext: PromptContext = {
        prefix,
        suffix,
        references: this.index.search(prefix),
        documentName: document.fileName.split(/[\\/]/).pop() ?? "untitled",
        systemInstruction: config.systemInstruction,
        maxSuggestionCharacters: config.maxSuggestionCharacters
      };

      const prompt = buildPrompt(promptContext);
      const maxTokens = estimateMaxTokens(config.maxSuggestionCharacters, prefix);

      const options: GenerateOptions = {
        prompt,
        temperature: variedTemp,
        maxTokens,
        maxCharacters: config.maxSuggestionCharacters,
        stopSequences: ["<|GW_END|>", "<|GW_SUFFIX|>"],
        signal: abortSignal
      };

      let result: GenerateResult;

      result = await this.client.generate(options);

      if (result.text && result.text.trim().length > 0) {
        const chunks = splitSuggestion(result.text, config.inlineSuggestionCharacters);
        const firstChunk = chunks.shift();
        if (!firstChunk) {
          continue;
        }
        this.queueRemainingSuggestion(document, position, firstChunk, chunks);
        const range = new vscode.Range(position, position);
        const item = new vscode.InlineCompletionItem(firstChunk, range);
        suggestions.push(item);
      }

    }

    return suggestions;
  }

  /** トリガー条件判定 */
  private shouldTrigger(
    config: GhostWriterConfig,
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.InlineCompletionContext
  ): boolean {
    // 手動トリガー時は常に許可
    if (config.triggerKind === "manual" && context.selectedCompletionInfo) {
      return true;
    }

    // インライン補完モード時
    if (config.triggerKind === "inline") {
      return true;
    }

    // 文末トリガー: ピリオド、改行、句点の直後
    if (config.triggerKind === "sentenceEnd") {
      const text = document.getText(new vscode.Range(
        new vscode.Position(position.line, 0),
        position
      ));
      return /[。\.!?]\s*$/.test(text);
    }

    // 段落末トリガー: 空行の直後
    if (config.triggerKind === "paragraphEnd") {
      const text = document.getText(new vscode.Range(
        new vscode.Position(Math.max(0, position.line - 2), 0),
        position
      ));
      return /\n\s*\n\s*$/.test(text);
    }

    // デフォルト: デバウンス
    return config.triggerKind === "debounce";
  }

  /** キャッシュキー生成 */
  private getCacheKey(document: vscode.TextDocument, position: vscode.Position, prefix: string, suffix: string, config: GhostWriterConfig): string {
    const hash = this.hashString([
      document.uri.toString(), document.version, position.line, position.character,
      config.provider, config.ollamaUrl, config.openrouterUrl, config.model,
      config.systemInstruction, config.temperature, config.maxSuggestionCharacters,
      prefix.slice(-500), suffix.slice(0, 300)
    ].join(":"));
    return hash;
  }

  /** 簡易ハッシュ関数 */
  private hashString(str: string): string {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash |= 0;
    }
    return hash.toString(36);
  }

  private cancelCurrentGeneration(): void {
    if (this.state.abortController) {
      this.state.abortController.abort();
      this.state.abortController = null;
    }
  }

  markDebouncedDocumentReady(document: vscode.TextDocument): void {
    this.debouncedDocumentVersions.set(document.uri.toString(), document.version);
  }

  hasPendingSuggestion(document: vscode.TextDocument): boolean {
    return this.pendingSuggestion?.documentUri === document.uri.toString();
  }

  private queueRemainingSuggestion(
    document: vscode.TextDocument,
    position: vscode.Position,
    firstChunk: string,
    chunks: string[]
  ): void {
    if (chunks.length === 0) {
      this.pendingSuggestion = undefined;
      return;
    }
    const offset = document.offsetAt(position);
    const beforeCursor = document.getText().slice(Math.max(0, offset - 240), offset);
    this.pendingSuggestion = {
      documentUri: document.uri.toString(),
      expectedOffset: offset + firstChunk.length,
      expectedTextBeforeCursor: `${beforeCursor}${firstChunk}`,
      chunks
    };
  }

  private takePendingSuggestion(
    document: vscode.TextDocument,
    position: vscode.Position,
    allText: string,
    offset: number
  ): string | undefined {
    const pending = this.pendingSuggestion;
    if (!pending) {
      return undefined;
    }
    const beforeCursor = allText.slice(Math.max(0, offset - pending.expectedTextBeforeCursor.length), offset);
    if (
      pending.documentUri !== document.uri.toString() ||
      pending.expectedOffset !== offset ||
      pending.expectedTextBeforeCursor !== beforeCursor
    ) {
      this.pendingSuggestion = undefined;
      return undefined;
    }

    const chunk = pending.chunks.shift();
    if (!chunk) {
      this.pendingSuggestion = undefined;
      return undefined;
    }
    pending.expectedOffset += chunk.length;
    pending.expectedTextBeforeCursor = `${pending.expectedTextBeforeCursor}${chunk}`.slice(-240);
    if (pending.chunks.length === 0) {
      this.pendingSuggestion = undefined;
    }
    return chunk;
  }

  private consumeDebouncedDocumentVersion(document: vscode.TextDocument): boolean {
    const key = document.uri.toString();
    if (this.debouncedDocumentVersions.get(key) !== document.version) {
      return false;
    }
    this.debouncedDocumentVersions.delete(key);
    return true;
  }

  /** キャッシュクリア */
  clearCache(): void {
    this.cache.clear();
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.pendingSuggestion = undefined;
  }

  /** 統計取得 */
  getCacheStats(): { hits: number; misses: number; size: number } {
    return { hits: this.cacheHits, misses: this.cacheMisses, size: this.cache.size };
  }

  /** プロバイダ更新 (設定変更時) */
  updateProvider(newProvider: IProvider): void {
    this.generation += 1;
    this.cancelCurrentGeneration();
    this.client = newProvider;
    this.clearCache();
  }
}
