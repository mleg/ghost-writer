import * as path from "node:path";
import * as vscode from "vscode";

export type ProviderType = "ollama" | "openrouter";

export type TriggerKind = "debounce" | "sentenceEnd" | "paragraphEnd" | "manual" | "inline";

export interface Persona {
  id: string;
  name: string;
  description: string;
  systemInstruction: string;
  temperature?: number;
  maxSuggestionCharacters?: number;
}

export interface GhostWriterConfig {
  enabled: boolean;
  provider: ProviderType;
  ollamaUrl: string;
  openrouterApiKey: string;
  openrouterUrl: string;
  model: string;
  languageIds: string[];
  predictionFileExtensions: string[];
  styleDirectory: string;
  fileExtensions: string[];
  maxReferenceFiles: number;
  maxFileSizeBytes: number;
  maxIndexSizeBytes: number;
  contextCharacters: number;
  maxSuggestionCharacters: number;
  inlineSuggestionCharacters: number;
  temperature: number;
  debounceMs: number;
  systemInstruction: string;
  triggerKind: TriggerKind;
  personas: Persona[];
  activePersonaId: string;
  enableCache: boolean;
  cacheTtlMs: number;
  debug: boolean;
}

const DEFAULT_PERSONAS: Persona[] = [
  {
    id: "default",
    name: "デフォルト",
    description: "バランスの取れた汎用的な文体",
    systemInstruction: "あなたは文書執筆を補助するゴーストライターです。直前の文章の言語、文体、語調、視点、書式を保って自然な続きを書いてください。"
  },
  {
    id: "formal",
    name: "フォーマル・ビジネス",
    description: "丁寧語・敬語を使ったビジネス文書向け",
    systemInstruction: "あなたはビジネス文書のプロフェッショナルなゴーストライターです。丁寧語・敬語を適切に使い、論理的で簡潔な文章を書いてください。箇条書きや見出し構造を保ちます。",
    temperature: 0.3,
    maxSuggestionCharacters: 800
  },
  {
    id: "creative",
    name: "クリエイティブ・小説",
    description: "感情豊かで描写的な小説・エッセイ向け",
    systemInstruction: "あなたは小説・エッセイのゴーストライターです。情景描写、感情表現、比喩を用いて、読者の心に残る文学的な文章を書いてください。一人称・三人称の視点を保ちます。",
    temperature: 0.8,
    maxSuggestionCharacters: 1000
  },
  {
    id: "technical",
    name: "技術文書・ドキュメント",
    description: "正確で構造化された技術文書向け",
    systemInstruction: "あなたは技術文書・APIドキュメントのゴーストライターです。正確性、一貫性、簡潔さを重視し、専門用語を適切に使用してください。コード例、手順、注意書きの形式を保ちます。",
    temperature: 0.2,
    maxSuggestionCharacters: 600
  },
  {
    id: "academic",
    name: "学術・論文",
    description: "客観的で論理的な学術論文向け",
    systemInstruction: "あなたは学術論文・レポートのゴーストライターです。客観的事実に基づき、論理的構成で、引用・参考文献形式を意識した文章を書いてください。主観を排し、受動態・定型表現を適切に用います。",
    temperature: 0.3,
    maxSuggestionCharacters: 800
  },
  {
    id: "casual",
    name: "カジュアル・ブログ",
    description: "親しみやすいブログ・SNS投稿向け",
    systemInstruction: "あなたはブログ・SNS投稿のゴーストライターです。読者に語りかけるような親しみやすいトーンで、絵文字や改行を効果的に使い、共感を呼ぶ文章を書いてください。",
    temperature: 0.7,
    maxSuggestionCharacters: 500
  }
];

const DEFAULTS = {
  enabled: true,
  provider: "ollama" as ProviderType,
  ollamaUrl: "http://127.0.0.1:11434",
  openrouterApiKey: "",
  openrouterUrl: "https://openrouter.ai/api/v1",
  model: "qwen2.5:7b",
  languageIds: ["plaintext", "markdown", "restructuredtext", "latex", "asciidoc"] as string[],
  predictionFileExtensions: [] as string[],
  styleDirectory: "",
  fileExtensions: [".txt", ".md", ".markdown", ".rst", ".adoc", ".tex"] as string[],
  maxReferenceFiles: 300,
  maxFileSizeKB: 512,
  maxIndexSizeMB: 100,
  contextCharacters: 4000,
  maxSuggestionCharacters: 500,
  inlineSuggestionCharacters: 80,
  temperature: 0.65,
  debounceMs: 650,
  systemInstruction: "あなたは文書執筆を補助するゴーストライターです。直前の文章の言語、文体、語調、視点、書式を保って自然な続きを書いてください。",
  triggerKind: "debounce" as TriggerKind,
  personas: DEFAULT_PERSONAS,
  activePersonaId: "default",
  enableCache: true,
  cacheTtlMs: 5 * 60 * 1000, // 5分
  debug: false,
} as const;

// 安全な数値取得 (型ガード + 範囲クリップ + デフォルトフォールバック)
function getNumber(config: vscode.WorkspaceConfiguration, key: string, defaultValue: number, min: number, max: number): number {
  const raw = config.get(key);
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(min, Math.min(max, raw));
  }
  return defaultValue;
}

// 安全な文字列取得
function getString(config: vscode.WorkspaceConfiguration, key: string, defaultValue: string): string {
  const raw = config.get(key);
  return typeof raw === "string" ? raw : defaultValue;
}

function getOpenRouterUrl(config: vscode.WorkspaceConfiguration): string {
  const configured = getString(config, "openrouterUrl", DEFAULTS.openrouterUrl).trim();
  try {
    const url = new URL(configured);
    if (url.protocol === "https:" && url.hostname === "openrouter.ai") {
      return url.toString().replace(/\/+$/, "");
    }
  } catch {
    // Use the trusted default below.
  }
  return DEFAULTS.openrouterUrl;
}

function getOllamaUrl(config: vscode.WorkspaceConfiguration): string {
  const configured = getString(config, "ollamaUrl", DEFAULTS.ollamaUrl).trim();
  try {
    const url = new URL(configured);
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) {
      return url.toString().replace(/\/+$/, "");
    }
  } catch {
    // Use the safe local default below.
  }
  return DEFAULTS.ollamaUrl;
}

// 安全な文字列配列取得
function getStringArray(config: vscode.WorkspaceConfiguration, key: string, defaultValue: string[]): string[] {
  const raw = config.get(key);
  if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
    return raw;
  }
  return defaultValue;
}

// 安全な真偽値取得
function getBoolean(config: vscode.WorkspaceConfiguration, key: string, defaultValue: boolean): boolean {
  const raw = config.get(key);
  return typeof raw === "boolean" ? raw : defaultValue;
}

// 安全なプロバイダ取得
function getProvider(config: vscode.WorkspaceConfiguration): ProviderType {
  const raw = config.get("provider");
  if (raw === "ollama" || raw === "openrouter") {
    return raw;
  }
  return DEFAULTS.provider;
}

// 安全なトリガー種別取得
function getTriggerKind(config: vscode.WorkspaceConfiguration): TriggerKind {
  const raw = config.get("triggerKind");
  if (raw === "debounce" || raw === "sentenceEnd" || raw === "paragraphEnd" || raw === "manual" || raw === "inline") {
    return raw;
  }
  return DEFAULTS.triggerKind;
}

// 安全なペルソナ配列取得
function getPersonas(config: vscode.WorkspaceConfiguration): Persona[] {
  const raw = config.get("personas");
  if (Array.isArray(raw)) {
    const valid = raw.filter((p): p is Persona =>
      typeof p === "object" && p !== null &&
      typeof p.id === "string" &&
      typeof p.name === "string" &&
      typeof p.description === "string" &&
      typeof p.systemInstruction === "string"
    );
    if (valid.length > 0) {
      return valid;
    }
  }
  return DEFAULT_PERSONAS;
}

export function getConfig(resource?: vscode.Uri): GhostWriterConfig {
  const config = vscode.workspace.getConfiguration("ghostWriter", resource);

  const provider = getProvider(config);
  const maxFileSizeKB = getNumber(config, "maxFileSizeKB", DEFAULTS.maxFileSizeKB, 1, 10240);
  // オーバーフロー防止: Number.MAX_SAFE_INTEGER / 1024 以上なら上限クリップ
  const safeMaxFileSizeKB = Math.min(maxFileSizeKB, Number.MAX_SAFE_INTEGER / 1024);
  const maxFileSizeBytes = safeMaxFileSizeKB * 1024;
  const maxIndexSizeMB = getNumber(config, "maxIndexSizeMB", DEFAULTS.maxIndexSizeMB, 1, 1024);
  const maxIndexSizeBytes = maxIndexSizeMB * 1024 * 1024;

  const contextCharacters = getNumber(config, "contextCharacters", DEFAULTS.contextCharacters, 200, 30000);
  const maxSuggestionCharacters = getNumber(config, "maxSuggestionCharacters", DEFAULTS.maxSuggestionCharacters, 20, 4000);
  const inlineSuggestionCharacters = getNumber(config, "inlineSuggestionCharacters", DEFAULTS.inlineSuggestionCharacters, 20, 500);
  const temperature = getNumber(config, "temperature", DEFAULTS.temperature, 0, 2);
  const debounceMs = getNumber(config, "debounceMs", DEFAULTS.debounceMs, 0, 5000);
  const maxReferenceFiles = getNumber(config, "maxReferenceFiles", DEFAULTS.maxReferenceFiles, 1, 5000);
  const cacheTtlMs = getNumber(config, "cacheTtlMs", DEFAULTS.cacheTtlMs, 1000, 3600000);

  const languageIds = getStringArray(config, "languageIds", DEFAULTS.languageIds);
  const predictionFileExtensions = getStringArray(
    config,
    "predictionFileExtensions",
    DEFAULTS.predictionFileExtensions
  ).map((ext) => (ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`));
  const fileExtensions = getStringArray(config, "fileExtensions", DEFAULTS.fileExtensions)
    .map((ext) => (ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`));

  const personas = getPersonas(config);
  const activePersonaId = getString(config, "activePersonaId", DEFAULTS.activePersonaId);
  // アクティブなペルソナが存在しない場合はデフォルトにフォールバック
  const activePersona = personas.find((p) => p.id === activePersonaId) ?? personas[0];
  const configuredInstruction = getString(config, "systemInstruction", DEFAULTS.systemInstruction).trim();

  // プロバイダ別デフォルトモデル
  const configuredModel = getString(config, "model", DEFAULTS.model).trim();
  // manifestの既定値(qwen2.5:7b)はOllama用。OpenRouterへ切替えただけの場合は有効な既定モデルへ置換する。
  const model = provider === "openrouter" && (!configuredModel || configuredModel === DEFAULTS.model)
    ? "openai/gpt-4o-mini"
    : configuredModel || DEFAULTS.model;

  return {
    enabled: getBoolean(config, "enabled", DEFAULTS.enabled),
    provider,
    ollamaUrl: getOllamaUrl(config),
    openrouterApiKey: "",
    openrouterUrl: getOpenRouterUrl(config),
    model: model,
    languageIds,
    predictionFileExtensions,
    styleDirectory: getString(config, "styleDirectory", DEFAULTS.styleDirectory).trim(),
    fileExtensions,
    maxReferenceFiles,
    maxFileSizeBytes,
    maxIndexSizeBytes,
    contextCharacters,
    maxSuggestionCharacters: activePersona.maxSuggestionCharacters ?? maxSuggestionCharacters,
    inlineSuggestionCharacters,
    temperature: activePersona.temperature ?? temperature,
    debounceMs,
    systemInstruction: activePersona.id === "default"
      ? configuredInstruction || DEFAULTS.systemInstruction
      : activePersona.systemInstruction,
    triggerKind: getTriggerKind(config),
    personas,
    activePersonaId: activePersona.id,
    enableCache: getBoolean(config, "enableCache", DEFAULTS.enableCache),
    cacheTtlMs,
    debug: getBoolean(config, "debug", DEFAULTS.debug)
  };
}

export function resolveStyleDirectory(config: GhostWriterConfig, resource?: vscode.Uri): string | undefined {
  if (!config.styleDirectory) {
    return undefined;
  }
  if (path.isAbsolute(config.styleDirectory)) {
    return path.normalize(config.styleDirectory);
  }
  const folder = resource
    ? vscode.workspace.getWorkspaceFolder(resource)
    : vscode.workspace.workspaceFolders?.[0];
  return folder ? path.resolve(folder.uri.fsPath, config.styleDirectory) : undefined;
}

export function isPredictionEnabledForDocument(config: GhostWriterConfig, document: vscode.TextDocument): boolean {
  if (config.predictionFileExtensions.length > 0) {
    return config.predictionFileExtensions.includes(path.extname(document.fileName).toLowerCase());
  }
  return config.languageIds.includes(document.languageId);
}
