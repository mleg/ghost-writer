import { describe, it, expect, beforeEach, vi } from "vitest";
import { splitIntoChunks, createGrams, normalizeText, DocumentIndex } from "../src/documentIndex.js";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

describe("documentIndex utilities", () => {
  describe("normalizeText", () => {
    it("should normalize fullwidth to halfwidth", () => {
      expect(normalizeText("Ｈｅｌｌｏ")).toBe("hello");
    });

    it("should normalize NFKC", () => {
      expect(normalizeText("ﬁ")).toBe("fi"); // ligature
    });

    it("should lowercase", () => {
      expect(normalizeText("HELLO")).toBe("hello");
    });

    it("should handle Japanese text", () => {
      expect(normalizeText("こんにちは")).toBe("こんにちは");
    });

    it("should handle mixed content", () => {
      expect(normalizeText("Hello 世界")).toBe("hello 世界");
    });
  });

  describe("createGrams", () => {
    it("should create trigrams from text", () => {
      const grams = createGrams("hello");
      expect(grams).toContain("hel");
      expect(grams).toContain("ell");
      expect(grams).toContain("llo");
    });

    it("should handle short text", () => {
      const grams = createGrams("ab");
      expect(grams).toContain("ab");
    });

    it("should handle empty text", () => {
      const grams = createGrams("");
      expect(grams.size).toBe(0);
    });

    it("should remove punctuation and whitespace", () => {
      const grams = createGrams("hello, world!");
      expect(grams).not.toContain("hel,");
      expect(grams).not.toContain(", w");
    });
  });

  describe("splitIntoChunks", () => {
    it("should split Japanese text at sentence boundaries", () => {
      const text = "第一文です。第二文です。第三文です。";
      const chunks = splitIntoChunks(text, 50);
      expect(chunks.length).toBeGreaterThan(0);
      // 文境界で分割されているか確認
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(50);
      }
    });

    it("should preserve paragraph breaks", () => {
      const text = "第一段落です。\n\n第二段落です。";
      const chunks = splitIntoChunks(text, 100);
      // 段落区切り \n\n が保持されているか
      const joined = chunks.join("");
      expect(joined).toContain("\n\n");
    });

    it("should handle single long sentence exceeding maxCharacters", () => {
      const text = "あ".repeat(200) + "。";
      const chunks = splitIntoChunks(text, 50);
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(50);
      }
    });

    it("should handle empty text", () => {
      expect(splitIntoChunks("", 100)).toEqual([]);
    });

    it("should handle text with only whitespace", () => {
      expect(splitIntoChunks("   \n\n  ", 100)).toEqual([]);
    });

    it("should fallback to paragraph split when no sentences detected", () => {
      // 文境界検出できないテキスト (記号のみ等)
      const text = "***\n\n###";
      const chunks = splitIntoChunks(text, 10);
      expect(chunks.length).toBeGreaterThan(0);
    });
  });

  describe("DocumentIndex", () => {
    let testDir: string;
    let index: DocumentIndex;

    beforeEach(async () => {
      testDir = await fs.mkdtemp(path.join(tmpdir(), "ghost-writer-test-"));
      index = new DocumentIndex();
    });

    afterEach(async () => {
      await fs.rm(testDir, { recursive: true, force: true });
    });

    it("should index and search Japanese text", async () => {
      await fs.writeFile(path.join(testDir, "travel.md"), "夏の京都では、朝早く静かな寺院を歩いた。");
      await fs.writeFile(path.join(testDir, "cooking.txt"), "玉ねぎを弱火で炒め、スープを仕上げる。");

      await index.rebuild(testDir, {
        extensions: [".md", ".txt"],
        maxFiles: 10,
        maxFileSizeBytes: 10_000
      });

      expect(index.fileCount).toBe(2);

      const results = index.search("京都の静かな寺院");
      expect(results.length).toBeGreaterThan(0);
      expect(results[0].path).toBe("travel.md");
      expect(results[0].score).toBeGreaterThan(0);
    });

    it("should complete words and repeated phrases without an LLM", async () => {
      await fs.writeFile(
        path.join(testDir, "reference.txt"),
        "The architecture uses a local dictionary.\nこれは重要な情報です。"
      );
      await index.rebuild(testDir, {
        extensions: [".txt"],
        maxFiles: 10,
        maxFileSizeBytes: 10_000
      });

      expect(index.completeLocally("The arch")).toContain("itecture");
      expect(index.completeLocally("これは重要な")).toContain("情報です。");
    });

    it("should respect maxFiles limit", async () => {
      for (let i = 0; i < 5; i++) {
        await fs.writeFile(path.join(testDir, `file${i}.txt`), `内容${i}`);
      }

      await index.rebuild(testDir, {
        extensions: [".txt"],
        maxFiles: 3,
        maxFileSizeBytes: 10_000
      });

      expect(index.fileCount).toBe(3);
    });

    it("should skip files exceeding maxFileSizeBytes", async () => {
      await fs.writeFile(path.join(testDir, "small.txt"), "小さい");
      await fs.writeFile(path.join(testDir, "large.txt"), "あ".repeat(20000));

      await index.rebuild(testDir, {
        extensions: [".txt"],
        maxFiles: 10,
        maxFileSizeBytes: 1000
      });

      expect(index.fileCount).toBe(1);
    });

    it("should enforce the total index size limit", async () => {
      await fs.writeFile(path.join(testDir, "first.txt"), "a".repeat(800));
      await fs.writeFile(path.join(testDir, "second.txt"), "b".repeat(800));

      await index.rebuild(testDir, {
        extensions: [".txt"],
        maxFiles: 10,
        maxFileSizeBytes: 1_000,
        maxTotalSizeBytes: 1_000
      });

      expect(index.fileCount).toBe(1);
    });

    it("should return empty results for empty query", () => {
      expect(index.search("")).toEqual([]);
      expect(index.search("   ")).toEqual([]);
    });

    it("should return empty results when index is empty", () => {
      expect(index.search("test")).toEqual([]);
    });

    it("should return results sorted by score descending", async () => {
      await fs.writeFile(path.join(testDir, "a.txt"), "京都 寺院 静か");
      await fs.writeFile(path.join(testDir, "b.txt"), "東京 ビル 都会");
      await fs.writeFile(path.join(testDir, "c.txt"), "京都 寺院 静か 朝 歩く");
      await fs.writeFile(path.join(testDir, "d.txt"), "京都 寺院"); // 部分一致

      await index.rebuild(testDir, {
        extensions: [".txt"],
        maxFiles: 10,
        maxFileSizeBytes: 10_000
      });

      const results = index.search("京都 寺院 静か");
      // b.txt はマッチしない (東京 ビル 都会) ので 3件 (a.txt, c.txt, d.txt)
      expect(results.length).toBe(3);
      // コサイン類似度では、クエリと完全一致で短い a.txt が最高スコア
      // (分母 sqrt(queryGrams * chunkGrams) が小さいほどスコアが高い)
      expect(results[0].path).toBe("a.txt");
      expect(results[0].score).toBeGreaterThanOrEqual(results[1].score);
      expect(results[1].score).toBeGreaterThanOrEqual(results[2].score);
    });

    it("should include score in results", async () => {
      await fs.writeFile(path.join(testDir, "test.txt"), "テスト文章");
      await index.rebuild(testDir, {
        extensions: [".txt"],
        maxFiles: 10,
        maxFileSizeBytes: 10_000
      });

      const results = index.search("テスト");
      expect(results[0]).toHaveProperty("score");
      expect(typeof results[0].score).toBe("number");
    });

    it("should clear index", async () => {
      await fs.writeFile(path.join(testDir, "test.txt"), "テスト");
      await index.rebuild(testDir, {
        extensions: [".txt"],
        maxFiles: 10,
        maxFileSizeBytes: 10_000
      });
      expect(index.fileCount).toBe(1);

      index.clear();
      expect(index.fileCount).toBe(0);
      expect(index.directory).toBeUndefined();
    });
  });
});
