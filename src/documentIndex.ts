import { promises as fs } from "node:fs";
import * as path from "node:path";

export interface IndexOptions {
  extensions: string[];
  maxFiles: number;
  maxFileSizeBytes: number;
  maxTotalSizeBytes?: number;
  chunkCharacters?: number;
}

export interface ReferenceMatch {
  path: string;
  text: string;
  score: number;
}

interface IndexedChunk {
  path: string;
  text: string;
  grams: Set<string>;
  offset: number; // ファイル内オフセット (同スコア時の決定的並び順用)
}

interface IndexedWord {
  text: string;
  count: number;
}

const ignoredDirectories = new Set([
  ".git", ".hg", ".svn", "node_modules", "dist", "out", "build", ".next", ".cache"
]);

/** 文字列をNFKC正規化し、小文字化する */
export function normalizeText(text: string): string {
  return text.normalize("NFKC").toLocaleLowerCase();
}

/** 文字列からtrigramセットを生成 (正規化済み前提) */
export function createGrams(text: string): Set<string> {
  // Unicode property escapes を使わずに句読点・記号・空白を除去
  const compact = text.replace(/[\s\p{P}\p{S}]+/gu, "");
  const grams = new Set<string>();
  const characters = Array.from(compact);
  if (characters.length < 3) {
    if (compact) {
      grams.add(compact);
    }
    return grams;
  }
  for (let index = 0; index <= characters.length - 3; index += 1) {
    grams.add(characters.slice(index, index + 3).join(""));
  }
  return grams;
}

export class DocumentIndex {
  private chunks: IndexedChunk[] = [];
  private invertedIndex = new Map<string, number[]>();
  private words = new Map<string, IndexedWord>();
  private indexedFiles = 0;
  private root: string | undefined;

  get fileCount(): number {
    return this.indexedFiles;
  }

  get directory(): string | undefined {
    return this.root;
  }

  clear(): void {
    this.chunks = [];
    this.invertedIndex.clear();
    this.words.clear();
    this.indexedFiles = 0;
    this.root = undefined;
  }

  async rebuild(root: string, options: IndexOptions): Promise<void> {
    const extensions = new Set(options.extensions.map((value) => value.toLowerCase()));
    const files: string[] = [];
    await collectFiles(root, extensions, options.maxFiles, files);

    const newChunks: IndexedChunk[] = [];
    const newWords = new Map<string, IndexedWord>();
    let indexedFiles = 0;
    let chunkOffset = 0;
    let indexedBytes = 0;
    const maxTotalSizeBytes = options.maxTotalSizeBytes ?? 100 * 1024 * 1024;

    for (const file of files) {
      // fs.stat で事前サイズチェック (巨大ファイル読み込み回避)
      const stat = await fs.stat(file).catch(() => undefined);
      if (!stat?.isFile() || stat.size > options.maxFileSizeBytes || indexedBytes + stat.size > maxTotalSizeBytes) {
        continue;
      }
      const text = await fs.readFile(file, "utf8").catch(() => "");
      if (!text.trim() || text.includes("\u0000")) {
        continue;
      }
      indexedFiles += 1;
      indexedBytes += stat.size;
      const relativePath = path.relative(root, file);
      const normalizedText = normalizeText(text);
      addWords(normalizedText, newWords);
      for (const chunk of splitIntoChunks(text, options.chunkCharacters ?? 1400)) {
        const normalizedChunk = normalizeText(chunk);
        newChunks.push({
          path: relativePath,
          text: chunk,
          grams: createGrams(normalizedChunk),
          offset: chunkOffset++
        });
      }
    }

    const newInvertedIndex = new Map<string, number[]>();
    for (let chunkId = 0; chunkId < newChunks.length; chunkId += 1) {
      for (const gram of newChunks[chunkId].grams) {
        const postings = newInvertedIndex.get(gram);
        if (postings) {
          postings.push(chunkId);
        } else {
          newInvertedIndex.set(gram, [chunkId]);
        }
      }
    }

    this.root = root;
    this.indexedFiles = indexedFiles;
    this.chunks = newChunks;
    this.invertedIndex = newInvertedIndex;
    this.words = newWords;
  }

  search(query: string, limit = 3): ReferenceMatch[] {
    if (!query.trim() || this.chunks.length === 0) {
      return [];
    }
    const normalizedQuery = normalizeText(query.slice(-1200));
    const queryGrams = createGrams(normalizedQuery);
    if (queryGrams.size === 0) {
      return [];
    }
    const hitCounts = new Map<number, number>();
    for (const gram of queryGrams) {
      const postings = this.invertedIndex.get(gram);
      if (!postings) {
        continue;
      }
      for (const chunkId of postings) {
        hitCounts.set(chunkId, (hitCounts.get(chunkId) ?? 0) + 1);
      }
    }

    return Array.from(hitCounts, ([chunkId, overlap]) => {
      const chunk = this.chunks[chunkId];
      const score = overlap / Math.sqrt(queryGrams.size * chunk.grams.size);
      return {
        path: chunk.path,
        text: chunk.text,
        score,
        // ソート用内部フィールド
        _sortKey: { score: -score, path: chunk.path, offset: chunk.offset }
      };
    })
      .sort((a, b) => {
        // スコア降順 → パス�順 → オフセット�順 で決定的並び順
        if (a._sortKey.score !== b._sortKey.score) {
          return a._sortKey.score - b._sortKey.score;
        }
        if (a._sortKey.path !== b._sortKey.path) {
          return a._sortKey.path.localeCompare(b._sortKey.path);
        }
        return a._sortKey.offset - b._sortKey.offset;
      })
      .slice(0, limit)
      .map(({ _sortKey, ...match }) => match);
  }

  /**
   * LLMを使わずに返せる、参照文書ベースの補完候補を取得する。
   * 単語の前方一致を優先し、次に直前の文字列と完全一致する定型句の続きを返す。
   */
  completeLocally(prefix: string, limit = 3): string[] {
    if (!prefix || this.chunks.length === 0) {
      return [];
    }

    const candidates: string[] = [];
    const word = getTrailingWord(prefix);
    if (word && Array.from(word).length >= 2) {
      const normalizedWord = normalizeText(word);
      const matches = Array.from(this.words.values())
        .filter((entry) => normalizeText(entry.text).startsWith(normalizedWord))
        .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
        .map((entry) => entry.text.slice(word.length))
        .filter((suffix) => suffix.length > 0);
      candidates.push(...matches);
    }

    if (candidates.length < limit) {
      const tail = Array.from(prefix).slice(-12).join("");
      if (Array.from(tail).length >= 3) {
        const phraseMatches = this.search(tail, 12)
          .flatMap((match) => extractContinuations(match.text, tail));
        candidates.push(...phraseMatches);
      }
    }

    return Array.from(new Set(candidates)).slice(0, limit);
  }
}

function addWords(text: string, words: Map<string, IndexedWord>): void {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
  for (const segment of segmenter.segment(text)) {
    if (!segment.isWordLike || Array.from(segment.segment).length < 2) {
      continue;
    }
    const key = normalizeText(segment.segment);
    const entry = words.get(key);
    if (entry) {
      entry.count += 1;
    } else {
      words.set(key, { text: segment.segment, count: 1 });
    }
  }
}

function getTrailingWord(text: string): string | undefined {
  const match = text.match(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*$/u);
  return match?.[0];
}

function extractContinuations(text: string, tail: string): string[] {
  const continuations: string[] = [];
  let start = text.indexOf(tail);
  while (start >= 0) {
    const rest = text.slice(start + tail.length);
    const match = rest.match(/^.{1,40}?(?:[。！？.!?\n]|$)/u);
    const continuation = match?.[0]?.trimEnd() ?? "";
    if (continuation) {
      continuations.push(continuation);
    }
    start = text.indexOf(tail, start + tail.length);
  }
  return continuations;
}

async function collectFiles(
  directory: string,
  extensions: Set<string>,
  maxFiles: number,
  output: string[]
): Promise<void> {
  if (output.length >= maxFiles) {
    return;
  }
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (output.length >= maxFiles) {
      return;
    }
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory() && !ignoredDirectories.has(entry.name) && !entry.name.startsWith(".")) {
      await collectFiles(fullPath, extensions, maxFiles, output);
    } else if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) {
      output.push(fullPath);
    }
  }
}

export function splitIntoChunks(text: string, maxCharacters: number): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return [];
  }

  // 段落ごとに分割してから文境界で処理 (段落区切り \n\n を保持)
  const paragraphs = normalized.split(/\n{2,}/);
  const segmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
  const allSentences: { text: string; isParagraphEnd: boolean }[] = [];

  for (let i = 0; i < paragraphs.length; i++) {
    const paragraph = paragraphs[i];
    const isLastParagraph = i === paragraphs.length - 1;
    for (const segment of segmenter.segment(paragraph)) {
      if (segment.isWordLike || segment.segment.trim().length > 0) {
        allSentences.push({ text: segment.segment, isParagraphEnd: false });
      }
    }
    if (!isLastParagraph) {
      // 段落境界マーカーを追加
      allSentences.push({ text: "\n\n", isParagraphEnd: true });
    }
  }

  // 文が検出されなかった場合 (全て空白等) はフォールバック
  if (allSentences.every((s) => s.isParagraphEnd || s.text.trim().length === 0)) {
    return splitIntoChunksFallback(normalized, maxCharacters);
  }

  const chunks: string[] = [];
  let current = "";
  for (const { text, isParagraphEnd } of allSentences) {
    // 単一文/セグメントが最大文字数を超える場合は強制分割
    if (text.length > maxCharacters) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      for (let start = 0; start < text.length; start += maxCharacters) {
        chunks.push(text.slice(start, start + maxCharacters));
      }
      continue;
    }
    // 段落境界は強制的にチャンク区切りにせず、文字数制限内なら含める
    const candidate = current + text;
    if (candidate.length > maxCharacters && current) {
      chunks.push(current);
      current = text;
    } else {
      current = candidate;
    }
  }
  if (current) {
    chunks.push(current);
  }
  return chunks;
}

function splitIntoChunksFallback(text: string, maxCharacters: number): string[] {
  const paragraphs = text.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = "";
  for (const paragraph of paragraphs) {
    if (paragraph.length > maxCharacters) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      for (let start = 0; start < paragraph.length; start += maxCharacters) {
        chunks.push(paragraph.slice(start, start + maxCharacters));
      }
      continue;
    }
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (candidate.length > maxCharacters && current) {
      chunks.push(current);
      current = paragraph;
    } else {
      current = candidate;
    }
  }
  if (current) {
    chunks.push(current);
  }
  return chunks;
}
