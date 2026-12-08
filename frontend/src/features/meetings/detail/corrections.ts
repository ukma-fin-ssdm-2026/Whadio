import type { RevisionInput, TranscriptRead } from "@/shared/api/types";

export interface Correction {
  segmentId: string;
  heard: string;
  corrected: string;
}

type Replacement = Omit<Correction, "segmentId">;

// A longer replacement reads as a rewritten sentence rather than a misheard term.
const MAX_WORDS = 3;
// The comparison table holds a number per pair of words; a larger change is not worth suggesting.
const MAX_CELLS = 250_000;

// Sentence punctuation only: symbols such as `+` and `#` belong to terms like C++ and C#.
const OPENING = /^[("'«“‘[{¿¡]+/u;
// A loop, not `/[…]+$/`: an unanchored run before `$` is retried from every position in it,
// which takes quadratic time on a long run of punctuation that does not end the text.
const CLOSING = new Set(")\"'»”’]}.,;:!?…");

function withoutClosing(text: string) {
  let end = text.length;
  while (end > 0 && CLOSING.has(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);
const bare = (words: string[]) => withoutClosing(words.join(" ").replace(OPENING, ""));

function commonTails(before: string[], after: string[]) {
  const width = after.length + 1;
  const table = new Array<number>((before.length + 1) * width).fill(0);
  const at = (i: number, j: number) => table[i * width + j] ?? 0;
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      table[i * width + j] =
        before[i] === after[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  return at;
}

function changedMiddle(before: string[], after: string[]): [string[], string[]] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end++;
  }
  return [before.slice(start, before.length - end), after.slice(start, after.length - end)];
}

function replacements(beforeText: string, afterText: string): Replacement[] {
  const [before, after] = changedMiddle(wordsOf(beforeText), wordsOf(afterText));
  if ((before.length + 1) * (after.length + 1) > MAX_CELLS) return [];
  const common = commonTails(before, after);
  const found: Replacement[] = [];
  let heard: string[] = [];
  let corrected: string[] = [];
  const close = () => {
    const pair = { heard: bare(heard), corrected: bare(corrected) };
    const replaced = heard.length > 0 && corrected.length > 0;
    const short = heard.length <= MAX_WORDS && corrected.length <= MAX_WORDS;
    if (replaced && short && pair.heard && pair.corrected && pair.heard !== pair.corrected) {
      found.push(pair);
    }
    heard = [];
    corrected = [];
  };
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    const word = before[i];
    if (word !== undefined && word === after[j]) {
      close();
      i++;
      j++;
    } else if (j < after.length && (i === before.length || common(i, j + 1) >= common(i + 1, j))) {
      corrected.push(after[j++] ?? "");
    } else {
      heard.push(before[i++] ?? "");
    }
  }
  close();
  return found;
}

export function corrections(base: TranscriptRead, input: RevisionInput): Correction[] {
  const original = new Map(base.segments.map(({ id, text }) => [id, text]));
  const found = new Map<string, Correction>();
  for (const { id, text } of input.segments ?? []) {
    for (const pair of replacements(original.get(id) ?? "", text)) {
      const key = pair.heard.toLowerCase();
      if (!found.has(key)) found.set(key, { segmentId: id, ...pair });
    }
  }
  return [...found.values()];
}

// A later correction of a waiting one's result in the same segment fixes that occurrence again,
// so the two become one correction from the words first heard; elsewhere they stay apart.
export function mergeCorrections(waiting: Correction[], found: Correction[]): Correction[] {
  let merged = [...waiting];
  for (const pair of found) {
    const earlier = merged.find(
      ({ segmentId, corrected }) => segmentId === pair.segmentId && corrected === pair.heard,
    );
    const next = earlier ? { ...pair, heard: earlier.heard } : pair;
    merged = merged.filter(
      (item) => item !== earlier && item.heard.toLowerCase() !== next.heard.toLowerCase(),
    );
    if (next.heard !== next.corrected) merged.push(next);
  }
  return merged;
}
