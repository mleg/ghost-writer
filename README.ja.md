# Ghost Writer: Tab Writing

**日本語** · [English](README.md)

![Ghost Writer banner](assets/images/banner.png)

コード補完のように文章を書けるVS Code拡張です。Ghost Writerは次の文章を予測し、VS Code標準のインライン候補として表示します。`Tab`で採用し、`Esc`で破棄できます。

メモ、記事、仕様書、技術文書、小説など、文章を書く作業をキーボード中心で進められます。

## 特長

- **Tabで採用** — VS Codeのゴーストテキストとして自然に表示
- **ローカル補完を優先** — 参照文書の単語・定型句はLLMを呼ばずに補完
- **自分の文体を参照** — TXT、Markdown、reStructuredText、AsciiDoc、LaTexをローカルで索引化
- **推論先を選択** — 既定のローカルOllama、またはOpenRouter
- **APIキーを保護** — OpenRouterのキーはVS Codeの秘密ストレージへ保存

> 参照文書はローカルで索引化されます。これはモデルの再学習ではなく、関連箇所を取り出す方式です。

## はじめ方

1. [Ollama](https://ollama.com/)をインストールして起動します。
2. モデルを取得します。

   ```powershell
   ollama pull qwen2.5:7b
   ```

3. VS Code MarketplaceからGhost Writerをインストールします。
4. `Ctrl+Shift+P`（macOSでは`Cmd+Shift+P`）でコマンドパレットを開き、**Ghost Writer: Open Settings** を実行して、プロバイダーとモデルを選びます。
5. テキストまたはMarkdownを開いて入力します。少し待つと候補が表示されます。

使用モデルが異なる場合は、`Ghost Writer: Model`を変更してください。

### VS Code内での設定場所

- 最も簡単なのは、コマンドパレットから **Ghost Writer: Open Settings** を実行する方法です。
- または、左側の拡張機能ビューで **Ghost Writer: Tab Writing** を選び、歯車アイコンから **Extension Settings** を開きます。
- 画面右下の `Ghost Writer` ステータスバー項目をクリックしても設定画面を開けます。参照フォルダー関連の操作はコマンドパレットから実行できます。

別PC上のOllamaを使う場合は、**Ghost Writer: Ollama URL** に `http://192.168.1.50:11434` のようなLAN内URLを指定します。OpenRouterを使う場合は、プロバイダーを `openrouter` に切り替え、**Ghost Writer: Set OpenRouter API Key** を実行してから **Ghost Writer: Model** にOpenRouterのモデルIDを指定します。

一連の設定は **Ghost Writer: Select AI Provider** から行えます。OpenRouterを選ぶと、直ちにパスワード形式のAPIキー入力欄が開き、キーはVS Codeの秘密ストレージだけに保存されます。

## 補完の流れ

1. 参照フォルダーから作ったローカル辞書を検索します。
2. 単語や定型句が見つかれば、LLMに問い合わせず即時に表示します。
3. 候補がない場合だけ、設定済みLLMに周辺文脈から続きを予測させます。
4. `Tab`で採用するか、`Esc`で破棄します。

参照フォルダーは起動時または **Ghost Writer: Refresh Reference Documents** の実行時にだけ読み込みます。その後の検索はメモリ上の索引で行います。

## 主要コマンド

- **Ghost Writer: Generate Continuation** — カーソル位置に続きを生成して挿入
- **Ghost Writer: Select Reference Folder** — 文体の参考にするフォルダーを選択
- **Ghost Writer: Refresh Reference Documents** — 参照文書を再索引化
- **Ghost Writer: Set OpenRouter API Key** — APIキーを秘密ストレージへ保存
- **Ghost Writer: Select AI Provider** — OllamaまたはOpenRouterを選択して、次の設定へ進む
- **Ghost Writer: Open Control Center** — プロバイダー、モデル、接続確認、参照文書、設定を開くネイティブメニュー
- **Ghost Writer: Toggle Predictions for This Session** — 保存済み設定を変えずに予測を一時停止／再開
- **Ghost Writer: Configure Prediction File Types** — 指定した拡張子だけで予測を有効化
- **Ghost Writer: Select Model** — プロバイダーのモデル一覧を読み込み、リストから選択
- **Ghost Writer: Run Connection Diagnostics** — 文書本文を送らずに接続状態を確認
- **Ghost Writer: Show Output** — 診断ログを表示

## 設定例

```json
{
  "ghostWriter.provider": "ollama",
  "ghostWriter.model": "qwen2.5:7b",
  "ghostWriter.styleDirectory": "writing-samples",
  "ghostWriter.maxSuggestionCharacters": 350,
  "ghostWriter.debounceMs": 650
}
```

主な設定は `ghostWriter.provider`、`ghostWriter.model`、`ghostWriter.styleDirectory`、`ghostWriter.contextCharacters`、`ghostWriter.maxSuggestionCharacters`、`ghostWriter.inlineSuggestionCharacters`、`ghostWriter.temperature`、`ghostWriter.debounceMs` です。`inlineSuggestionCharacters` の既定値は80文字で、Tab採用後には既に生成された残りを次の候補として表示します。

参照文書の合計インデックス上限は `ghostWriter.maxIndexSizeMB`（既定値100MB）で設定できます。

## プライバシー

既定のOllamaでは、文書の周辺文脈と参照文書の抜粋は設定済みのローカルOllamaサーバーだけへ送られます。OpenRouterを選ぶ場合は、それらがOpenRouterと選択したモデル提供元へ送信されます。OpenRouterのAPIキーは公式HTTPSエンドポイントだけへ送信し、ワークスペース設定で指定されたURLには送信しません。

機密性の高い文章ではローカルOllamaを利用するか、参照フォルダーを空欄にしてください。配布パッケージは許可リスト方式で作られ、実行ファイル、公開ドキュメント、ライセンス、公開画像だけを含みます。

## 開発

```powershell
npm install
npm test
npm run package
```

VS Codeで`F5`を押すとExtension Development Hostを起動できます。

## ライセンス

[MIT](LICENSE)
