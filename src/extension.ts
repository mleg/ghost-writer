import * as path from "node:path";
import * as vscode from "vscode";
import { WritingCompletionProvider } from "./completionProvider";
import { getConfig, isLoopbackOpenRouterUrl, isPredictionEnabledForDocument, resolveStyleDirectory } from "./config";
import { DocumentIndex } from "./documentIndex";
import { IProvider, createProvider } from "./providers";

let index: DocumentIndex;
let output: vscode.OutputChannel;
let statusBar: vscode.StatusBarItem;
let currentProvider: IProvider | null = null;
let completionProvider: WritingCompletionProvider;
let secrets: vscode.SecretStorage;
let openRouterKeyPrompt: Promise<boolean> | undefined;
let completionErrorNotificationVisible = false;
let predictionsTemporarilyPaused = false;
let providerRefreshGeneration = 0;
const inlineDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
// rebuildIndex 多重実行防止用ミューテックス
let rebuildLock = false;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  output = vscode.window.createOutputChannel("Ghost Writer");
  index = new DocumentIndex();
  secrets = context.secrets;
  const initialConfig = await getRuntimeConfig(vscode.window.activeTextEditor?.document.uri);
  currentProvider = await createProvider(initialConfig, output);
  completionProvider = new WritingCompletionProvider(
    currentProvider,
    index,
    output,
    getConfig,
    (message) => void showCompletionError(message),
    () => predictionsTemporarilyPaused
  );
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 80);
  statusBar.command = {
    command: "ghostWriter.openControlCenter",
    title: "Ghost Writer: Open Control Center"
  };
  statusBar.tooltip = "Ghost Writer: Open Control Center";
  context.subscriptions.push(output, statusBar);

  // 対象言語の判定はプロバイダ内で行う。設定変更後も再起動不要で反映できる。
  const selector: vscode.DocumentSelector = [
    { scheme: "file" },
    { scheme: "untitled" }
  ];
  context.subscriptions.push(
    vscode.languages.registerInlineCompletionItemProvider(selector, completionProvider),
    vscode.commands.registerCommand("ghostWriter.generateContinuation", () => generateAtCursor()),
    vscode.commands.registerCommand("ghostWriter.refreshStyleIndex", () => rebuildIndex()),
    vscode.commands.registerCommand("ghostWriter.selectStyleDirectory", () => selectStyleDirectory()),
    vscode.commands.registerCommand("ghostWriter.showOutput", () => output.show()),
    vscode.commands.registerCommand("ghostWriter.openSettings", () => openSettings()),
    vscode.commands.registerCommand("ghostWriter.selectModel", () => selectModel()),
    vscode.commands.registerCommand("ghostWriter.configureProvider", () => configureProvider()),
    vscode.commands.registerCommand("ghostWriter.openControlCenter", () => openControlCenter()),
    vscode.commands.registerCommand("ghostWriter.togglePredictions", () => togglePredictions()),
    vscode.commands.registerCommand("ghostWriter.configurePredictionFileTypes", () => configurePredictionFileTypes()),
    vscode.commands.registerCommand("ghostWriter.testConnection", () => testConnection()),
    vscode.commands.registerCommand("ghostWriter.setOpenRouterApiKey", () => setOpenRouterApiKey()),
    vscode.commands.registerCommand("ghostWriter.clearOpenRouterApiKey", () => clearOpenRouterApiKey()),
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration("ghostWriter")) {
        updateStatus();
        if (
          event.affectsConfiguration("ghostWriter.styleDirectory") ||
          event.affectsConfiguration("ghostWriter.fileExtensions") ||
          event.affectsConfiguration("ghostWriter.maxReferenceFiles") ||
          event.affectsConfiguration("ghostWriter.maxFileSizeKB") ||
          event.affectsConfiguration("ghostWriter.maxIndexSizeMB")
        ) {
          await rebuildIndex(false);
        }
        // プロバイダ変更時はプロバイダを再作成
        if (event.affectsConfiguration("ghostWriter.provider") ||
            event.affectsConfiguration("ghostWriter.ollamaUrl") ||
            event.affectsConfiguration("ghostWriter.openrouterUrl") ||
            event.affectsConfiguration("ghostWriter.model")) {
          const newConfig = await refreshCurrentProvider(vscode.window.activeTextEditor?.document.uri);
          if (event.affectsConfiguration("ghostWriter.provider") && newConfig.provider === "openrouter") {
            void promptForOpenRouterApiKey();
          }
        }
      }
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      void refreshCurrentProvider(editor?.document.uri);
    }),
    vscode.workspace.onDidChangeTextDocument((event) => scheduleInlineCompletion(event.document))
  );

  updateStatus();
  await rebuildIndex(false);
  output.appendLine("Ghost Writer activated.");
}

export function deactivate(): void {
  for (const timer of inlineDebounceTimers.values()) {
    clearTimeout(timer);
  }
  inlineDebounceTimers.clear();
  index?.clear();
}

function scheduleInlineCompletion(document: vscode.TextDocument): void {
  const config = getConfig(document.uri);
  if (
    !config.enabled ||
    predictionsTemporarilyPaused ||
    config.triggerKind !== "debounce" ||
    !isPredictionEnabledForDocument(config, document)
  ) {
    return;
  }

  const key = document.uri.toString();
  const previousTimer = inlineDebounceTimers.get(key);
  if (previousTimer) {
    clearTimeout(previousTimer);
  }

  const requestedVersion = document.version;
  const delay = completionProvider.hasPendingSuggestion(document) ? 0 : config.debounceMs;
  const timer = setTimeout(() => {
    inlineDebounceTimers.delete(key);
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.toString() !== key || editor.document.version !== requestedVersion) {
      return;
    }
    const inlineSuggestionsEnabled = vscode.workspace
      .getConfiguration("editor", document.uri)
      .get<boolean>("inlineSuggest.enabled", true);
    if (!inlineSuggestionsEnabled) {
      output.appendLine("[Completion] VS Code inline suggestions are disabled (editor.inlineSuggest.enabled).");
      return;
    }
    completionProvider.markDebouncedDocumentReady(document);
    void vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
  }, delay);
  inlineDebounceTimers.set(key, timer);
}

async function rebuildIndex(showNotification = true): Promise<void> {
  // 多重実行防止
  if (rebuildLock) {
    output.appendLine("[Index] Skipped: a rebuild is already in progress.");
    return;
  }
  rebuildLock = true;

  const editorUri = vscode.window.activeTextEditor?.document.uri;
  const config = getConfig(editorUri);
  const directory = resolveStyleDirectory(config, editorUri);
  if (!directory) {
    index.clear();
    updateStatus();
    rebuildLock = false;
    if (showNotification) {
      void vscode.window.showInformationMessage("No reference folder is configured.");
    }
    return;
  }

  statusBar.text = "$(sync~spin) 👻 Ghost Writer";
  statusBar.show();
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: "Ghost Writer: Loading reference documents"
      },
      () => index.rebuild(directory, {
        extensions: config.fileExtensions,
        maxFiles: config.maxReferenceFiles,
        maxFileSizeBytes: config.maxFileSizeBytes,
        maxTotalSizeBytes: config.maxIndexSizeBytes
      })
    );
    completionProvider?.clearCache();
    output.appendLine(`[Index] Loaded ${index.fileCount} files from ${directory}.`);
    if (showNotification) {
      void vscode.window.showInformationMessage(`Ghost Writer: Loaded ${index.fileCount} reference documents.`);
    }
  } catch (error) {
    index.clear();
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[Index] ${message}`);
    if (showNotification) {
      void vscode.window.showErrorMessage(`Could not load reference documents: ${message}`);
    }
  } finally {
    updateStatus();
    rebuildLock = false;
  }
}

async function selectStyleDirectory(): Promise<void> {
  const selected = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: "Use This Folder"
  });
  if (!selected?.[0]) {
    return;
  }

  const uri = selected[0];
  const value = uri.fsPath;
  await vscode.workspace
    .getConfiguration("ghostWriter", vscode.window.activeTextEditor?.document.uri)
    .update("styleDirectory", value, vscode.ConfigurationTarget.Global);
  await rebuildIndex();
}

async function openSettings(): Promise<void> {
  await vscode.commands.executeCommand(
    "workbench.action.openSettings",
    "@ext:tetsuji16.ghost-writer-ollama"
  );
}

async function selectModel(): Promise<void> {
  await selectModelForCurrentProvider(false);
}

type ControlCenterAction = "provider" | "model" | "diagnostics" | "references" | "settings" | "togglePredictions" | "fileTypes";

interface ControlCenterItem extends vscode.QuickPickItem {
  action?: ControlCenterAction;
  kind?: vscode.QuickPickItemKind;
}

async function openControlCenter(): Promise<void> {
  const config = await getRuntimeConfig(vscode.window.activeTextEditor?.document.uri);
  const provider = providerLabel(config.provider);
  const choice = await vscode.window.showQuickPick<ControlCenterItem>([
    { label: "Current setup", kind: vscode.QuickPickItemKind.Separator },
    {
      label: `$(check) ${provider}`,
      description: config.model,
      detail: "Current provider and model",
      action: "model"
    },
    { label: "Configuration", kind: vscode.QuickPickItemKind.Separator },
    {
      label: "$(plug) Change AI Provider",
      description: `${provider} is selected`,
      detail: "Switch between Ollama and OpenRouter",
      action: "provider"
    },
    {
      label: "$(symbol-class) Choose Model",
      description: config.model,
      detail: `Browse models available from ${provider}`,
      action: "model"
    },
    {
      label: "$(debug-start) Test Connection",
      detail: "Check the configured provider without sending document text",
      action: "diagnostics"
    },
    { label: "Predictions", kind: vscode.QuickPickItemKind.Separator },
    {
      label: predictionsTemporarilyPaused ? "$(play) Resume Predictions" : "$(debug-pause) Pause Predictions",
      detail: predictionsTemporarilyPaused
        ? "Resume inline predictions for this VS Code session"
        : "Pause inline predictions until VS Code is restarted or resumed",
      action: "togglePredictions"
    },
    {
      label: "$(symbol-array) Configure Prediction File Types",
      description: config.predictionFileExtensions.length ? config.predictionFileExtensions.join(", ") : "All supported text files",
      detail: "Enable or disable predictions by file extension",
      action: "fileTypes"
    },
    { label: "Writing references", kind: vscode.QuickPickItemKind.Separator },
    {
      label: "$(folder-opened) Select Reference Folder",
      detail: "Use local documents for style retrieval and dictionary completions",
      action: "references"
    },
    {
      label: "$(settings-gear) Open Extension Settings",
      detail: "Open advanced Ghost Writer settings",
      action: "settings"
    }
  ], {
    title: "Ghost Writer",
    placeHolder: "Choose an action"
  });

  switch (choice?.action) {
    case "provider":
      await configureProvider();
      break;
    case "model":
      await selectModel();
      break;
    case "diagnostics":
      await testConnection();
      break;
    case "togglePredictions":
      togglePredictions();
      break;
    case "fileTypes":
      await configurePredictionFileTypes();
      break;
    case "references":
      await selectStyleDirectory();
      break;
    case "settings":
      await openSettings();
      break;
  }
}

function togglePredictions(): void {
  predictionsTemporarilyPaused = !predictionsTemporarilyPaused;
  completionProvider.clearCache();
  updateStatus();
  void vscode.window.showInformationMessage(
    predictionsTemporarilyPaused
      ? "Ghost Writer predictions are paused for this VS Code session."
      : "Ghost Writer predictions are resumed."
  );
}

async function configurePredictionFileTypes(): Promise<void> {
  const resource = vscode.window.activeTextEditor?.document.uri;
  const config = getConfig(resource);
  const supportedTypes = [
    { extension: ".txt", description: "Plain text" },
    { extension: ".md", description: "Markdown" },
    { extension: ".markdown", description: "Markdown" },
    { extension: ".rst", description: "reStructuredText" },
    { extension: ".adoc", description: "AsciiDoc" },
    { extension: ".tex", description: "LaTeX" }
  ];
  const currentExtension = path.extname(vscode.window.activeTextEditor?.document.fileName ?? "").toLowerCase();
  if (currentExtension && !supportedTypes.some((item) => item.extension === currentExtension)) {
    supportedTypes.push({ extension: currentExtension, description: "Current document" });
  }
  const allFilesKey = "__all_supported_text_files__";
  const isAllFilesEnabled = config.predictionFileExtensions.length === 0;
  const choice = await vscode.window.showQuickPick(
    [
      {
        label: "$(check-all) All supported text files",
        description: "No extension filter",
        detail: "Recommended when you want predictions in every supported document",
        extension: allFilesKey,
        picked: isAllFilesEnabled
      },
      ...supportedTypes.map((item) => ({
        label: item.extension,
        description: item.description,
        extension: item.extension,
        picked: !isAllFilesEnabled && config.predictionFileExtensions.includes(item.extension)
      }))
    ],
    {
      title: "Ghost Writer: Prediction File Types",
      placeHolder: "Choose the file extensions where predictions are enabled",
      canPickMany: true
    }
  );
  if (!choice) {
    return;
  }
  const extensions = choice.some((item) => item.extension === allFilesKey)
    ? []
    : choice.map((item) => item.extension);
  await vscode.workspace
    .getConfiguration("ghostWriter", resource)
    .update("predictionFileExtensions", extensions, vscode.ConfigurationTarget.Global);
  void vscode.window.showInformationMessage(
    extensions.length
      ? `Ghost Writer predictions enabled for: ${extensions.join(", ")}`
      : "Ghost Writer predictions enabled for all supported text files."
  );
}

async function testConnection(): Promise<void> {
  const resource = vscode.window.activeTextEditor?.document.uri;
  const config = await getRuntimeConfig(resource);
  const provider = await createProvider(config, output);
  output.appendLine(`[Diagnostic] Provider=${providerLabel(config.provider)}, model=${config.model}`);
  output.appendLine(`[Diagnostic] Endpoint=${config.provider === "ollama" ? config.ollamaUrl : config.openrouterUrl}`);
  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Ghost Writer: Testing connection…"
    },
    () => provider.testConnection()
  );
  if (result.ok) {
    output.appendLine("[Diagnostic] Connection succeeded.");
    void vscode.window.showInformationMessage("Ghost Writer: Connection succeeded.");
    return;
  }

  const message = result.error ?? "Unknown connection error";
  output.appendLine(`[Diagnostic] Connection failed: ${message}`);
  const action = await vscode.window.showErrorMessage(
    `Ghost Writer connection failed: ${message}`,
    config.provider === "openrouter" ? "Set API Key" : "Open Settings",
    "Show Output"
  );
  if (action === "Set API Key") {
    await setOpenRouterApiKey();
  } else if (action === "Open Settings") {
    await openSettings();
  } else if (action === "Show Output") {
    output.show();
  }
}

async function configureProvider(): Promise<void> {
  while (true) {
    const resource = vscode.window.activeTextEditor?.document.uri;
    const config = getConfig(resource);
    const selection = await vscode.window.showQuickPick([
      {
        label: "$(server) Ollama",
        description: config.provider === "ollama" ? "Current provider" : "Local or LAN-hosted models",
        detail: "Connect to Ollama on this computer or another computer on your LAN",
        provider: "ollama" as const
      },
      {
        label: "$(globe) OpenRouter",
        description: config.provider === "openrouter" ? "Current provider" : "OpenRouter-hosted models",
        detail: "Use an API key stored securely by VS Code",
        provider: "openrouter" as const
      }
    ], {
      title: "Ghost Writer: Change AI Provider (1/2)",
      placeHolder: "Select the AI provider for writing completions"
    });
    if (!selection) {
      return;
    }
    await vscode.workspace
      .getConfiguration("ghostWriter", resource)
      .update("provider", selection.provider, vscode.ConfigurationTarget.Global);

    if (selection.provider === "openrouter" && !await promptForOpenRouterApiKey()) {
      return;
    }
    if (!await selectModelForCurrentProvider(true)) {
      return;
    }
  }
}

type ModelSelectionResult = "selected" | "back" | "refresh" | "settings" | "cancelled";

interface ModelQuickPickItem extends vscode.QuickPickItem {
  model: string;
}

async function selectModelForCurrentProvider(allowBack: boolean): Promise<boolean> {
  const resource = vscode.window.activeTextEditor?.document.uri;
  while (true) {
    let config = await getRuntimeConfig(resource);
    if (config.provider === "openrouter" && !config.openrouterApiKey) {
      if (!await promptForOpenRouterApiKey()) {
        return false;
      }
      config = await getRuntimeConfig(resource);
    }

    const provider = await createProvider(config, output);
    const models = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Ghost Writer: Loading ${providerLabel(config.provider)} models…`
      },
      async () => provider.listModels ? provider.listModels() : []
    );
    if (models.length === 0) {
      const action = await vscode.window.showWarningMessage(
        `No ${providerLabel(config.provider)} models were found.`,
        "Open Connection Settings"
      );
      if (action === "Open Connection Settings") {
        await openProviderSettings(config.provider);
      }
      return false;
    }

    const result = await showModelQuickPick(config, models, resource, allowBack);
    if (result === "refresh") {
      continue;
    }
    if (result === "settings") {
      await openProviderSettings(config.provider);
      return false;
    }
    if (result === "back" && allowBack) {
      return true;
    }
    return false;
  }
}

function showModelQuickPick(
  config: Awaited<ReturnType<typeof getRuntimeConfig>>,
  models: string[],
  resource: vscode.Uri | undefined,
  allowBack: boolean
): Promise<ModelSelectionResult> {
  return new Promise((resolve) => {
    const quickPick = vscode.window.createQuickPick<ModelQuickPickItem>();
    const refreshButton: vscode.QuickInputButton = {
      iconPath: new vscode.ThemeIcon("refresh"),
      tooltip: "Refresh model list"
    };
    const settingsButton: vscode.QuickInputButton = {
      iconPath: new vscode.ThemeIcon("gear"),
      tooltip: "Open connection settings"
    };
    let settled = false;
    let accepting = false;
    const finish = (result: ModelSelectionResult) => {
      if (settled) {
        return;
      }
      settled = true;
      quickPick.hide();
      quickPick.dispose();
      resolve(result);
    };

    quickPick.title = allowBack ? "Ghost Writer Setup (2/2)" : "Ghost Writer: Select Model";
    quickPick.placeholder = `Select a ${providerLabel(config.provider)} model`;
    quickPick.matchOnDescription = true;
    quickPick.buttons = [
      ...(allowBack ? [vscode.QuickInputButtons.Back] : []),
      refreshButton,
      settingsButton
    ];
    quickPick.items = [...new Set(models)].sort((a, b) => a.localeCompare(b)).map((model) => ({
      label: model,
      description: model === config.model ? "Current model" : undefined,
      model
    }));
    quickPick.onDidAccept(async () => {
      const choice = quickPick.selectedItems[0];
      if (!choice || accepting) {
        return;
      }
      accepting = true;
      quickPick.busy = true;
      quickPick.enabled = false;
      try {
        await vscode.workspace
          .getConfiguration("ghostWriter", resource)
          .update("model", choice.model, vscode.ConfigurationTarget.Global);
        void vscode.window.showInformationMessage(`Ghost Writer is ready: ${providerLabel(config.provider)} / ${choice.model}`);
        finish("selected");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(`Ghost Writer could not save the model: ${message}`);
        quickPick.busy = false;
        quickPick.enabled = true;
      } finally {
        accepting = false;
      }
    });
    quickPick.onDidTriggerButton((button) => {
      if (button === vscode.QuickInputButtons.Back) {
        finish("back");
      } else if (button === refreshButton) {
        finish("refresh");
      } else {
        finish("settings");
      }
    });
    quickPick.onDidHide(() => {
      if (!accepting) {
        finish("cancelled");
      }
    });
    quickPick.show();
  });
}

async function openProviderSettings(provider: "ollama" | "openrouter"): Promise<void> {
  const setting = provider === "ollama" ? "ghostWriter.ollamaUrl" : "ghostWriter.openrouterUrl";
  await vscode.commands.executeCommand(
    "workbench.action.openSettings",
    `@ext:tetsuji16.ghost-writer-ollama ${setting}`
  );
}

async function generateAtCursor(): Promise<void> {
  if (!currentProvider) {
    void vscode.window.showErrorMessage("The provider is not initialized.");
    return;
  }
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return;
  }
  const document = editor.document;
  const config = await getRuntimeConfig(document.uri);
  const provider = await createProvider(config, output);
  const position = editor.selection.active;
  const documentVersion = document.version;
  const offset = document.offsetAt(position);
  const text = document.getText();
  const prefix = text.slice(Math.max(0, offset - config.contextCharacters), offset);
  const suffix = text.slice(offset, offset + Math.floor(config.contextCharacters / 2));
  const cancellation = new vscode.CancellationTokenSource();

  try {
    const completion = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Ghost Writer (${config.model}) is writing…`,
        cancellable: true
      },
      async (_progress, token) => {
        token.onCancellationRequested(() => cancellation.cancel());
        const { buildPrompt, estimateMaxTokens } = await import("./providers.js");
        const promptContext = {
          prefix,
          suffix,
          references: index.search(prefix),
          documentName: path.basename(document.fileName),
          systemInstruction: config.systemInstruction,
          maxSuggestionCharacters: config.maxSuggestionCharacters
        };
        const prompt = buildPrompt(promptContext);
        const maxTokens = estimateMaxTokens(config.maxSuggestionCharacters, prefix);

        const abortController = new AbortController();
        token.onCancellationRequested(() => abortController.abort());

        const result = await provider.generate({
          prompt,
          temperature: config.temperature,
          maxTokens,
          maxCharacters: config.maxSuggestionCharacters,
          stopSequences: ["<|GW_END|>", "<|GW_SUFFIX|>"],
          signal: abortController.signal
        });
        return result.text;
      }
    );
    if (
      completion &&
      vscode.window.activeTextEditor === editor &&
      document.version === documentVersion &&
      editor.selection.active.isEqual(position)
    ) {
      await editor.edit((builder) => builder.insert(position, completion));
    } else if (completion) {
      output.appendLine("[Generate] Discarded a stale result because the document changed.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[Generate] ${message}`);
    const action = await vscode.window.showErrorMessage(
      `Ghost Writer: ${message}`,
      "Show Log"
    );
    if (action) {
      output.show();
    }
  } finally {
    cancellation.dispose();
  }
}

async function getRuntimeConfig(resource?: vscode.Uri): Promise<ReturnType<typeof getConfig>> {
  const config = getConfig(resource);
  const storedKey = await secrets.get("openrouterApiKey") ?? "";
  const localProxy = config.provider === "openrouter" && isLoopbackOpenRouterUrl(config.openrouterUrl);
  return {
    ...config,
    openrouterApiKey: storedKey || (localProxy ? "local" : "")
  };
}

async function refreshCurrentProvider(resource?: vscode.Uri): Promise<ReturnType<typeof getConfig>> {
  const refreshGeneration = ++providerRefreshGeneration;
  const config = await getRuntimeConfig(resource);
  const provider = await createProvider(config, output);
  if (refreshGeneration === providerRefreshGeneration) {
    currentProvider = provider;
    completionProvider?.updateProvider(provider);
  }
  return config;
}

async function setOpenRouterApiKey(): Promise<boolean> {
  const key = await vscode.window.showInputBox({
    title: "Ghost Writer: OpenRouter API Key",
    prompt: "The key is stored only in VS Code Secret Storage.",
    password: true,
    ignoreFocusOut: true
  });
  if (!key) {
    return false;
  }
  await secrets.store("openrouterApiKey", key.trim());
  await refreshCurrentProvider(vscode.window.activeTextEditor?.document.uri);
  void vscode.window.showInformationMessage("Saved the OpenRouter API key in Secret Storage.");
  return true;
}

async function promptForOpenRouterApiKey(): Promise<boolean> {
  const config = getConfig(vscode.window.activeTextEditor?.document.uri);
  if (config.provider === "openrouter" && isLoopbackOpenRouterUrl(config.openrouterUrl)) {
    // A loopback proxy injects the real key upstream, so a placeholder is enough.
    return true;
  }
  if (await secrets.get("openrouterApiKey")) {
    return true;
  }
  if (openRouterKeyPrompt) {
    return openRouterKeyPrompt;
  }
  openRouterKeyPrompt = setOpenRouterApiKey();
  try {
    return await openRouterKeyPrompt;
  } finally {
    openRouterKeyPrompt = undefined;
  }
}

async function clearOpenRouterApiKey(): Promise<void> {
  await secrets.delete("openrouterApiKey");
  await refreshCurrentProvider(vscode.window.activeTextEditor?.document.uri);
  void vscode.window.showInformationMessage("Removed the saved OpenRouter API key.");
}

async function showCompletionError(message: string): Promise<void> {
  if (completionErrorNotificationVisible) {
    return;
  }
  completionErrorNotificationVisible = true;
  try {
    const config = await getRuntimeConfig(vscode.window.activeTextEditor?.document.uri);
    const action = await vscode.window.showErrorMessage(
      `Ghost Writer could not generate a completion: ${message}`,
      config.provider === "openrouter" ? "Set API Key" : "Run Diagnostics",
      "Show Output"
    );
    if (action === "Set API Key") {
      await setOpenRouterApiKey();
    } else if (action === "Run Diagnostics") {
      await testConnection();
    } else if (action === "Show Output") {
      output.show();
    }
  } finally {
    completionErrorNotificationVisible = false;
  }
}

function updateStatus(): void {
  const config = getConfig(vscode.window.activeTextEditor?.document.uri);
  if (!config.enabled) {
    statusBar.hide();
    return;
  }
  const icon = predictionsTemporarilyPaused ? "$(circle-slash)" : "👻";
  statusBar.text = index?.fileCount
    ? `${icon} Ghost Writer \u00b7 ${index.fileCount}`
    : `${icon} Ghost Writer`;
  statusBar.tooltip = predictionsTemporarilyPaused
    ? "Ghost Writer: Predictions paused — Open Control Center"
    : "Ghost Writer: Open Control Center";
  statusBar.show();
}

function providerLabel(provider: "ollama" | "openrouter"): string {
  return provider === "openrouter" ? "OpenRouter" : "Ollama";
}
