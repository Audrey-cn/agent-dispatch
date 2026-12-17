/**
 * Streaming splitter for inline <think>/<thinking>/<thought> tags emitted by third-party models.
 * Must survive arbitrary TCP/SSE chunk boundaries, including tags cut mid-token, as well as
 * orphan closing tags (e.g. DeepSeek-R1/QwQ templates that prefill <think> and only emit </think>).
 */
const TAG_PAIRS = [
  { open: "<think>", close: "</think>" },
  { open: "<thinking>", close: "</thinking>" },
  { open: "<thought>", close: "</thought>" },
] as const;

const ALL_OPEN_TAGS = TAG_PAIRS.map(p => p.open);
const ALL_CLOSE_TAGS = TAG_PAIRS.map(p => p.close);

export interface ThinkSegment {
  text: string;
  thought: boolean;
}

export class InlineThinkSplitter {
  hasExtracted = false;

  private buffer = "";
  private activeCloseTag: string | undefined;

  push(chunk: string): ThinkSegment[] {
    this.buffer += chunk;
    return this.drain(false);
  }

  flush(): ThinkSegment[] {
    return this.drain(true);
  }

  private drain(final: boolean): ThinkSegment[] {
    const out: ThinkSegment[] = [];

    for (;;) {
      if (this.activeCloseTag) {
        const index = indexOfTag(this.buffer, this.activeCloseTag);
        if (index >= 0) {
          const text = this.buffer.slice(0, index);
          this.buffer = this.buffer.slice(index + this.activeCloseTag.length);
          this.activeCloseTag = undefined;
          if (text) out.push({ text, thought: true });
          continue;
        }
        if (final) {
          if (this.buffer) out.push({ text: this.buffer, thought: true });
          this.buffer = "";
          break;
        }
        const cut = this.buffer.length - partialSuffix(this.buffer, [this.activeCloseTag]);
        if (cut > 0) {
          out.push({ text: this.buffer.slice(0, cut), thought: true });
          this.buffer = this.buffer.slice(cut);
        }
        break;
      }

      const openMatch = findEarliestTag(this.buffer, ALL_OPEN_TAGS);
      const closeMatch = findEarliestTag(this.buffer, ALL_CLOSE_TAGS);

      // Orphan closing tag (e.g. "...reasoning...</think>final answer")
      if (closeMatch && (!openMatch || closeMatch.index < openMatch.index)) {
        const text = this.buffer.slice(0, closeMatch.index);
        this.buffer = this.buffer.slice(closeMatch.index + closeMatch.tag.length);
        this.hasExtracted = true;
        if (text) out.push({ text, thought: true });
        continue;
      }

      if (openMatch) {
        const text = this.buffer.slice(0, openMatch.index);
        const pair = TAG_PAIRS.find(p => p.open === openMatch.tag)!;
        this.buffer = this.buffer.slice(openMatch.index + openMatch.tag.length);
        this.activeCloseTag = pair.close;
        this.hasExtracted = true;
        if (text) out.push({ text, thought: false });
        continue;
      }

      if (final) {
        if (this.buffer) out.push({ text: this.buffer, thought: false });
        this.buffer = "";
        break;
      }
      const cut = this.buffer.length - partialSuffix(this.buffer, [...ALL_OPEN_TAGS, ...ALL_CLOSE_TAGS]);
      if (cut > 0) {
        out.push({ text: this.buffer.slice(0, cut), thought: false });
        this.buffer = this.buffer.slice(cut);
      }
      break;
    }

    return out;
  }
}

function indexOfTag(buffer: string, tag: string): number {
  return buffer.toLowerCase().indexOf(tag);
}

function findEarliestTag(buffer: string, tags: readonly string[]): { index: number; tag: string } | undefined {
  const lower = buffer.toLowerCase();
  let best: { index: number; tag: string } | undefined;
  for (const tag of tags) {
    const index = lower.indexOf(tag);
    if (index >= 0 && (!best || index < best.index)) {
      best = { index, tag };
    }
  }
  return best;
}

/** Length of the longest suffix of `buffer` that is a proper prefix of any tag in `tags`. */
function partialSuffix(buffer: string, tags: readonly string[]): number {
  const lower = buffer.toLowerCase();
  let longest = 0;
  for (const tag of tags) {
    const max = Math.min(tag.length - 1, lower.length);
    for (let length = max; length > longest; length--) {
      if (lower.endsWith(tag.slice(0, length))) {
        longest = length;
        break;
      }
    }
  }
  return longest;
}
