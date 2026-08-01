/**
 * Split a generated continuation into short, readable inline-suggestion steps.
 * Prefer sentence and word boundaries so Tab acceptance feels intentional.
 */
export function splitSuggestion(text: string, maxCharacters: number): string[] {
  const characters = Array.from(text);
  const chunkSize = Math.max(20, maxCharacters);
  const chunks: string[] = [];
  let start = 0;

  while (start < characters.length) {
    const end = Math.min(characters.length, start + chunkSize);
    if (end === characters.length) {
      chunks.push(characters.slice(start).join(""));
      break;
    }

    const minimumBoundary = start + Math.min(20, Math.floor(chunkSize / 2));
    let boundary = -1;
    for (let index = minimumBoundary; index < end; index += 1) {
      if (/[。！？.!?\n]/u.test(characters[index])) {
        boundary = index + 1;
        break;
      }
    }
    if (boundary < 0) {
      for (let index = end - 1; index >= minimumBoundary; index -= 1) {
        if (/\s/u.test(characters[index])) {
          boundary = index + 1;
          break;
        }
      }
    }
    if (boundary < 0) {
      boundary = end;
    }

    chunks.push(characters.slice(start, boundary).join(""));
    start = boundary;
  }

  return chunks.filter((chunk) => chunk.length > 0);
}
