/**
 * Builds one page's text from pdf.js text items, in the order the page draws
 * them. pdf.js marks most line ends itself; items it does not mark (stamps,
 * labels, text from form XObjects) are separated by their positions, and a
 * vertical gap clearly larger than a line becomes a blank line, so paragraph
 * chunking finds paragraph breaks inside a page.
 */

export interface PdfTextRun {
  readonly str: string;
  readonly hasEOL: boolean;
  /** `[a, b, c, d, e, f]` text matrix in page space. */
  readonly transform: readonly number[];
  readonly width: number;
  readonly height: number;
}

/** A move down by more than this many text heights starts a paragraph. */
const PARAGRAPH_GAP = 1.7;
/** A move up or down by more than this share of the text height starts a line. */
const LINE_SHIFT = 0.5;
/** A horizontal gap wider than this share of the text height separates words. */
const WORD_GAP = 0.15;

interface LastRun {
  readonly x: number;
  readonly y: number;
  readonly endX: number;
  readonly size: number;
  readonly endsWithSpace: boolean;
}

export class PageTextBuilder {
  private text = '';
  private last: LastRun | undefined;
  private lineEnded = false;

  /** Adds a run; `keep` false drops its text but keeps its line end. */
  add(run: PdfTextRun, keep = true): void {
    if (!keep || run.str.length === 0) {
      if (run.hasEOL) this.lineEnded = true;
      return;
    }
    const x = run.transform[4] ?? 0;
    const y = run.transform[5] ?? 0;
    const size =
      run.height > 0 ? run.height : Math.hypot(run.transform[2] ?? 0, run.transform[3] ?? 0) || 1;
    const last = this.last;
    if (last) this.text += this.separator(last, x, y, size, run.str);
    this.text += run.str;
    this.last = {
      x,
      y,
      endX: x + run.width,
      size,
      endsWithSpace: /\s$/.test(run.str),
    };
    this.lineEnded = run.hasEOL;
  }

  /** Text that is not part of the page's drawing, such as an annotation, as its own paragraph. */
  addBlock(text: string): void {
    if (text.length === 0) return;
    this.text += this.text.length > 0 ? `\n\n${text}` : text;
    this.last = undefined;
    this.lineEnded = false;
  }

  toString(): string {
    return this.text;
  }

  private separator(last: LastRun, x: number, y: number, size: number, next: string): string {
    const height = Math.max(last.size, size);
    const down = last.y - y;
    const newLine = this.lineEnded || Math.abs(down) > height * LINE_SHIFT;
    if (newLine) {
      const paragraph = down > height * PARAGRAPH_GAP || down < -height * LINE_SHIFT;
      return paragraph ? '\n\n' : '\n';
    }
    if (last.endsWithSpace || /^\s/.test(next)) return '';
    const apart = x - last.endX > height * WORD_GAP || x < last.x;
    return apart ? ' ' : '';
  }
}
