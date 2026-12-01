/**
 * Builds one page's text from pdf.js text items, in the order the page draws
 * them. pdf.js marks most line ends itself; items it does not mark (stamps,
 * labels, text from form XObjects) are separated by their positions. A move
 * down that is clearly larger than both the text height and the page's own
 * usual line step becomes a blank line, so paragraph chunking finds paragraph
 * breaks inside a page without splitting double-spaced text line by line.
 */

export interface PdfTextRun {
  readonly str: string;
  readonly hasEOL: boolean;
  /** `[a, b, c, d, e, f]` text matrix in page space. */
  readonly transform: readonly number[];
  readonly width: number;
  readonly height: number;
}

/** A move up or down by at most this share of the text height stays on the line (superscripts). */
const SAME_LINE_SHIFT = 0.7;
/** A paragraph starts at a move down of more than this many text heights... */
const PARAGRAPH_GAP = 1.7;
/** ...and of more than this many of the page's usual line steps. */
const PARAGRAPH_STEP = 1.45;
/** A move up by more than this many text heights (a new column or block) starts a paragraph. */
const BLOCK_JUMP = 1.2;
/** Line steps a page needs before its usual step is used. */
const MIN_LINE_STEPS = 3;
/** A horizontal gap wider than this share of the text height separates words. */
const WORD_GAP = 0.15;

interface PlacedRun {
  readonly kind: 'run';
  readonly str: string;
  readonly hasEOL: boolean;
  readonly keep: boolean;
  readonly x: number;
  readonly y: number;
  readonly endX: number;
  readonly size: number;
}

type PageItem = PlacedRun | { readonly kind: 'block'; readonly text: string };

export class PageTextBuilder {
  private readonly items: PageItem[] = [];

  /** Adds a run; `keep` false drops its text but keeps its line end. */
  add(run: PdfTextRun, keep = true): void {
    const x = run.transform[4] ?? 0;
    const y = run.transform[5] ?? 0;
    const size =
      run.height > 0 ? run.height : Math.hypot(run.transform[2] ?? 0, run.transform[3] ?? 0) || 1;
    this.items.push({
      kind: 'run',
      str: run.str,
      hasEOL: run.hasEOL,
      keep,
      x,
      y,
      endX: x + run.width,
      size,
    });
  }

  /** Text that is not part of the page's drawing, such as an annotation, as its own paragraph. */
  addBlock(text: string): void {
    if (text.length > 0) this.items.push({ kind: 'block', text });
  }

  toString(): string {
    const lineStep = this.typicalLineStep();
    let text = '';
    let last: PlacedRun | undefined;
    let lineEnded = false;
    for (const item of this.items) {
      if (item.kind === 'block') {
        text += text.length > 0 ? `\n\n${item.text}` : item.text;
        last = undefined;
        lineEnded = false;
        continue;
      }
      if (!item.keep || item.str.length === 0) {
        if (item.hasEOL) lineEnded = true;
        continue;
      }
      if (last) text += separator(last, item, lineEnded, lineStep);
      text += item.str;
      last = item;
      lineEnded = item.hasEOL;
    }
    return text;
  }

  /** The lower median move down between consecutive lines of this page, or undefined. */
  private typicalLineStep(): number | undefined {
    const steps: number[] = [];
    let last: PlacedRun | undefined;
    for (const item of this.items) {
      if (item.kind !== 'run' || !item.keep || item.str.length === 0) continue;
      if (last) {
        const down = last.y - item.y;
        const height = Math.max(last.size, item.size);
        if (down > height * SAME_LINE_SHIFT && down < height * 4) steps.push(down);
      }
      last = item;
    }
    // Too few lines say nothing about the page's spacing.
    if (steps.length < MIN_LINE_STEPS) return undefined;
    steps.sort((a, b) => a - b);
    return steps[Math.floor((steps.length - 1) / 2)];
  }
}

function separator(
  last: PlacedRun,
  next: PlacedRun,
  lineEnded: boolean,
  lineStep: number | undefined
): string {
  const height = Math.max(last.size, next.size);
  const down = last.y - next.y;
  if (lineEnded || Math.abs(down) > height * SAME_LINE_SHIFT) {
    const gap = Math.max(height * PARAGRAPH_GAP, (lineStep ?? 0) * PARAGRAPH_STEP);
    const paragraph = down > gap || down < -height * BLOCK_JUMP;
    return paragraph ? '\n\n' : '\n';
  }
  if (/\s$/.test(last.str) || /^\s/.test(next.str)) return '';
  const apart = next.x - last.endX > height * WORD_GAP || next.x < last.x;
  return apart ? ' ' : '';
}
