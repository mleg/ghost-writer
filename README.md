# Ghost Writer: Tab Writing

![Banner](assets/images/banner.png)

文章を書くための、コード補完のような体験をVS Codeにもたらします。Ghost Writerは文脈から次の文章を予測し、VS Code上に**薄い灰色のインライン候補**として表示します。散文、記事、メモ、仕様書、小説などを、`Tab`で自然に書き進められます。

候補はVS Code標準のゴーストテキストとして表示され、`Tab`で採用、`Esc`で破棄できます。既存の編集操作を崩さず、必要なときだけ文章作成を加速します。

> まずはローカルOllamaで始められます。単語や定型句を参照文書から補完できる場合は、LLMに問い合わせません。

## 主な機能

- カーソル位置に **薄い灰色 (ghost text)** で続きを提案（`Tab`で採用 / `Esc`で破棄）
- コマンドから任意のタイミングで続きを生成して挿入
- カーソル前後を見て、言語・語調・Markdown書式を維持
- 指定フォルダー内の文書から関連する文章を検索し、文体・語彙・構成の参考として利用
- 起動・再読み込み時に文字3-gramの転置辞書を作成し、入力中は一致候補だけを高速検索
- 参照文書にある単語の前方一致・繰り返し定型句はローカル辞書で即時補完し、LLMを呼ばない
- 標準で `.txt`、`.md`、`.markdown`、`.rst`、`.adoc`、`.tex` に対応
- **Ollama** (ローカル推論) と **OpenRouter** (クラウド推論) を切替可能
- 6種類のペルソナ (デフォルト / フォーマル / クリエイティブ / 技術 / 学術 / カジュアル)
- 入力停止後は1回だけ生成し、同一文書状態ではキャッシュを再利用

> 「参照文書の学習」はモデル自体の追加学習ではありません。ローカルで文書を索引化し、現在の文章に関連する箇所だけを生成時の参考資料としてOllamaへ渡すRAG方式です。

参照フォルダーは補完のたびに読み直しません。起動時または「参照文書を再読み込み」の実行時だけ解析し、以後はメモリ上の転置辞書を検索します。

ローカル辞書で単語や定型句を補完できる場合は、OllamaやOpenRouterに問い合わせません。候補がない文章の続きを予測する場合だけLLMを使うため、待ち時間とトークン消費を抑えられます。

## セットアップ

1. [Ollama](https://ollama.com/)をインストールして起動します。
2. 利用するモデルを取得します。

   ```powershell
   ollama pull qwen2.5:7b
   ```

3. このプロジェクトで依存関係をインストールし、ビルドします。

   ```powershell
   npm install
   npm run compile
   ```

4. VS Codeでこのフォルダーを開き、`F5`を押して「Ghost Writer拡張を起動」を選びます。
5. 起動した拡張機能開発ホストでMarkdownまたはテキストファイルを開き、文章を入力します。

モデル名が異なる場合は、設定画面で `Ghost Writer: Model` を変更してください。

## しくみ

1. 直前の文章からローカル辞書を検索し、単語・定型句を即時補完します。
2. ローカルで候補が見つからない場合だけ、選択したLLMに続きを予測させます。
3. 候補は編集位置にゴーストテキストとして出し、`Tab`で確定します。

参照フォルダーを指定すると、その中の文書をローカル索引化します。これはモデルの追加学習ではなく、関連する断片を補完時の参考にする方式です。

## 使い方

文章を入力して少し待つと、カーソル位置に**続きが薄い灰色で表示されます**。AIの提案であることを示すために通常のテキストより薄い灰色でレンダリングされます。

### 基本操作

| キー | 動作 |
|---|---|
| `Tab` | **提案を確定（採用）** |
| `Esc` | **提案を破棄** |
| 入力 | 提案の自動更新を開始 |
| 待機 | 入力停止から `ghostWriter.debounceMs` ミリ秒後に再生成 |

> **ポイント**: VS Code のインライン候補はマウスを一切使わず、キーボードだけで採用・破棄できます。提案の色は薄い灰色なので、確定するまで既存の文章と視覚的に区別されます。

### コマンドパレット

- `Ghost Writer: 文章の続きを生成` — 手動で生成してカーソル位置に挿入
- `Ghost Writer: 参照フォルダーを選択` — 文体の参考にするフォルダーを選択
- `Ghost Writer: 参照文書を再読み込み` — 変更した参考文書を索引へ反映
- `Ghost Writer: ログを表示` — デバッグログをOutputパネルに表示

### プロバイダ切替

`ghostWriter.provider` で `ollama` (ローカル) と `openrouter` (クラウド) を切替できます。OpenRouterを使う場合は、コマンドパレットから `Ghost Writer: OpenRouter APIキーを設定` を実行してください。キーはVS Codeの秘密ストレージに保存され、`settings.json` やVSIXには書き込まれません。

### ペルソナ切替

`ghostWriter.activePersonaId` で文書スタイルを切り替えられます。プリセット:

- `default` — 汎用 (デフォルト)
- `formal` — ビジネス・敬語
- `creative` — 文学・小説
- `technical` — 技術文書・APIドキュメント
- `academic` — 学術論文
- `casual` — ブログ・SNS

ステータスバーの `Ghost Writer · 数字` は読み込んだ参照ファイル数です。クリックすると再読み込みします。

## おすすめ設定例

ワークスペースの `.vscode/settings.json`:

```json
{
  "ghostWriter.provider": "openrouter",
  "ghostWriter.model": "openai/gpt-4o-mini",
  "ghostWriter.activePersonaId": "technical",
  "ghostWriter.styleDirectory": "writing-samples",
  "ghostWriter.maxSuggestionCharacters": 350,
  "ghostWriter.temperature": 0.6,
  "ghostWriter.debounceMs": 800
}
```

`styleDirectory` には絶対パス、またはワークスペースからの相対パスを指定できます。フォルダー選択コマンドを使えば設定ファイルを直接編集する必要はありません。

## 設定

| 設定 | 既定値 | 内容 |
|---|---:|---|
| `ghostWriter.enabled` | `true` | 自動インライン補完の有効・無効 |
| `ghostWriter.provider` | `ollama` | LLM プロバイダ (`ollama` / `openrouter`) |
| `ghostWriter.ollamaUrl` | `http://127.0.0.1:11434` | Ollama API URL |
| `ghostWriter.openrouterUrl` | `https://openrouter.ai/api/v1` | OpenRouter API URL |
| `ghostWriter.model` | プロバイダ別 | 使用モデル |
| `ghostWriter.languageIds` | plaintext等 | 補完対象のVS Code言語ID |
| `ghostWriter.styleDirectory` | 空 | 参考文書フォルダー |
| `ghostWriter.fileExtensions` | txt/md等 | 索引対象の拡張子 |
| `ghostWriter.maxReferenceFiles` | `300` | 読み込む最大ファイル数 |
| `ghostWriter.maxFileSizeKB` | `512` | 1ファイルの最大サイズ |
| `ghostWriter.contextCharacters` | `4000` | 現在の文書から送る前方コンテキスト量 |
| `ghostWriter.maxSuggestionCharacters` | `500` | 1回の提案の最大文字数 |
| `ghostWriter.temperature` | `0.65` | 生成の多様性 |
| `ghostWriter.debounceMs` | `650` | 入力停止から生成までの待ち時間 |
| `ghostWriter.triggerKind` | `debounce` | トリガー条件 (debounce/sentenceEnd/paragraphEnd/manual/inline) |
| `ghostWriter.activePersonaId` | `default` | アクティブなペルソナ |
| `ghostWriter.enableCache` | `true` | 提案キャッシュ |
| `ghostWriter.systemInstruction` | 日本語の執筆指示 | モデルへ渡す追加指示 |

## 対応ファイルを増やす

参考資料として読み込む種類は `ghostWriter.fileExtensions` に追加できます。

```json
{
  "ghostWriter.fileExtensions": [
    ".txt",
    ".md",
    ".markdown",
    ".rst",
    ".adoc",
    ".tex",
    ".org"
  ]
}
```

インライン補完するエディターの種類は `ghostWriter.languageIds` にVS Codeの言語IDを追加します。

## VSIXを作る

```powershell
npm install --global @vscode/vsce
npm run package
vsce package
```

生成された `.vsix` はVS Codeの「Extensions: Install from VSIX...」からインストールできます。

## 開発

```powershell
npm install
npm test
npm run package
```

`F5`で拡張機能開発ホストを起動できます。パッケージ対象は許可リストで管理され、実行ファイル・公開ドキュメント・公開画像だけがVSIXへ入ります。

## プライバシー

既定のOllama利用時、編集中の文書コンテキストと関連する参考文書の断片はローカルの `ghostWriter.ollamaUrl` にだけ送られます。OpenRouterを選ぶと、それらの内容はOpenRouterおよび選択したモデル提供元へ送信されます。秘密情報を含む文章ではローカルOllamaを使うか、参照フォルダーを設定しないでください。

配布用VSIXは許可リストで作成します。拡張機能の実行ファイル、README、ライセンス、公開アイコン以外の作業ファイル・会話添付・テストは含まれません。

## トラブルシューティング

- 提案が出ない: `ollama list` でモデル名を確認し、`ghostWriter.model` と一致させます。
- 接続できない: `http://127.0.0.1:11434/api/tags` が開けるか確認します。
- 生成が遅い: 小さいモデルを使うか、`contextCharacters` と `maxSuggestionCharacters` を減らします。
- ログを確認する: コマンドパレットから `Ghost Writer: ログを表示` を実行します。
- VS Code標準のインライン候補設定が無効な場合は、`editor.inlineSuggest.enabled` を `true` にします。
