# Ghost Writer: Tab Writing — Marketplace introduction

文章の続きを、書きたい流れのままに。

Ghost Writerは、VS Codeで文章を書くためのインライン補完拡張です。LLMが次の文を予測し、淡いゴーストテキストとして提案します。候補は`Tab`で採用、`Esc`で破棄。記事、メモ、技術文書、小説まで、キーボードから手を離さずに書き進められます。

## Highlights

- **Tabで続きが入る** — VS Code標準のインライン候補として自然に動作
- **ローカル優先** — 参照文書にある単語や定型句はLLMを呼ばずに補完
- **文体を参照** — 指定フォルダーのTXT・Markdownなどをローカル索引化
- **選べる推論先** — Ollamaによるローカル推論、またはOpenRouterを選択可能
- **秘密を守る設計** — OpenRouter APIキーはVS Codeの秘密ストレージへ保存

## Start writing

1. Ollamaを起動し、使用するモデルを取得します。
2. VS CodeでGhost Writerを有効にします。
3. 文章を入力して少し待ち、表示された候補を`Tab`で採用します。

ローカルOllamaを選ぶ限り、文章はローカルのOllamaサーバーにのみ送信されます。OpenRouterを選んだ場合に送信される内容の範囲は、拡張機能のREADMEに記載しています。
