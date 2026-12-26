/**
 * Positions of the rewritten text, back in the authored text.
 *
 * The build type-checks the rewritten sources, so TypeScript reports positions in a text the author never sees. The
 * edits of a file say how it was rewritten: {@link originalOffsets} turns them into one function from an offset in the
 * rewritten text to an offset in the authored one, and {@link authoredDiagnostics} applies it to a diagnostic.
 *
 * - text no edit touched, or copied by a generator ({@link EditOrigin.copied}): the exact position;
 * - generated text: the construct that caused it ({@link Edit.anchor}), as the author can only act there.
 */
import type { Diagnostic } from "typescript/sync";
import { appliedEdits, applyEdits, type Edit } from "./plan.ts";

/** A part of the rewritten text. */
interface Segment {
  /** Offset of its first character in the rewritten text. */
  at: number;
  /** Offset of that character in the authored text. */
  start: number;
  /** The next characters follow it in the authored text too; otherwise they all have its position. */
  exact: boolean;
}

/**
 * Last element that is not after a value
 * @param items - the elements, in order; the first one is never after the value
 * @param value - the value
 * @param of - what is compared in an element
 * @returns its index
 */
function lastNotAfter<T>(items: readonly T[], value: number, of: (item: T) => number): number {
  let low = 0;
  let high = items.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (of(items[middle]) <= value) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * Create the function that finds, for an offset in the text rewritten by {@link applyEdits}, the one in the authored
 * text
 * @param edits - the edits of the file, in any order
 * @returns the function
 */
export function originalOffsets(edits: Edit[]): (offset: number) => number {
  const segments: Segment[] = [{ at: 0, start: 0, exact: true }];
  // Length of the rewritten text minus the one of the authored text, up to the current edit
  let shift = 0;
  for (const edit of appliedEdits(edits)) {
    const at = edit.start + shift;
    const anchor = edit.anchor ?? edit.start;
    segments.push({ at, start: anchor, exact: false });
    for (const origin of edit.origins ?? []) {
      segments.push({ at: at + origin.at, start: origin.start, exact: !!origin.copied });
      segments.push({ at: at + origin.at + origin.length, start: anchor, exact: false });
    }
    shift += edit.text.length - (edit.end - edit.start);
    segments.push({ at: edit.end + shift, start: edit.end, exact: true });
  }
  return offset => {
    // Several segments start at the same offset when one is empty: the last one holds the character
    const segment = segments[lastNotAfter(segments, offset, item => item.at)];
    return segment.exact ? segment.start + offset - segment.at : segment.start;
  };
}

/** A text, by line. */
class Lines {
  /** Offset of the first character of each line. */
  private readonly starts: number[];

  /**
   * Split a text in lines, as TypeScript does
   * @param text - the text
   */
  constructor(private readonly text: string) {
    this.starts = [0, ...Array.from(text.matchAll(/\r\n|[\n\r\u2028\u2029]/g), match => match.index + match[0].length)];
  }

  /**
   * Offset of a position
   * @param position - zero-based line and character
   * @returns the offset
   */
  offsetOf(position: Position): number {
    return this.starts[position.line] + position.character;
  }

  /**
   * Position of an offset
   * @param offset - the offset
   * @returns zero-based line and character
   */
  positionOf(offset: number): Position {
    const line = lastNotAfter(this.starts, offset, start => start);
    return { line, character: offset - this.starts[line] };
  }

  /**
   * Lines a code frame shows: all of them up to four, the first and last two of a longer range
   * @param first - first line
   * @param last - last line
   * @returns the lines, without their terminator
   */
  frame(first: number, last: number): { line: number; text: string }[] {
    const numbers =
      last - first >= 4
        ? [first, first + 1, last - 1, last]
        : Array.from({ length: last - first + 1 }, (_, index) => first + index);
    return numbers.map(line => ({
      line,
      text: this.text.slice(this.starts[line], this.starts[line + 1]).replace(/[\n\r\u2028\u2029]+$/, "")
    }));
  }
}

/** Zero-based line and UTF-16 character. */
type Position = NonNullable<Diagnostic["startPosition"]>;

/** What {@link authoredDiagnostics} needs to know of a rewritten file. */
export interface RewrittenFile {
  /** The authored text. */
  original: string;
  /** Its edits. */
  edits: Edit[];
}

/**
 * Create the function that moves a position of a rewritten file to the authored one
 * @param file - the rewritten file
 * @returns the function
 */
export function authoredPositions(file: RewrittenFile): (position: Position) => Position {
  const original = new Lines(file.original);
  const rewritten = new Lines(applyEdits(file.original, file.edits));
  const offset = originalOffsets(file.edits);
  return position => original.positionOf(offset(rewritten.offsetOf(position)));
}

/**
 * Split a text in lines, as TypeScript does
 * @param text - the text
 * @returns the lines, without their terminator
 */
export function linesOf(text: string): string[] {
  return text.split(/\r\n|[\n\r\u2028\u2029]/);
}

/**
 * Create the function that moves a diagnostic of the rewritten sources to the authored ones: its position, its code
 * frame, its chained messages and its related information, each in its own file
 * @param files - the rewritten files, by name; a diagnostic of any other file is right already
 * @returns the function
 */
export function authoredDiagnostics(files: ReadonlyMap<string, RewrittenFile>): (diagnostic: Diagnostic) => Diagnostic {
  const cache = new Map<string, { original: Lines; rewritten: Lines; offset: (offset: number) => number }>();
  /**
   * What is needed to move the positions of a file, made once
   * @param fileName - the file
   * @returns undefined for a file that was not rewritten
   */
  const mapOf = (fileName: string | undefined) => {
    const file = fileName === undefined ? undefined : files.get(fileName);
    if (!file) return undefined;
    let map = cache.get(fileName!);
    if (!map) {
      map = {
        original: new Lines(file.original),
        rewritten: new Lines(applyEdits(file.original, file.edits)),
        offset: originalOffsets(file.edits)
      };
      cache.set(fileName!, map);
    }
    return map;
  };
  /**
   * Move a diagnostic
   * @param diagnostic - reported on the rewritten text
   * @returns the same one, on the authored text
   */
  const move = (diagnostic: Diagnostic): Diagnostic => {
    const moved = { ...diagnostic };
    if (diagnostic.messageChain) moved.messageChain = diagnostic.messageChain.map(move);
    if (diagnostic.relatedInformation) moved.relatedInformation = diagnostic.relatedInformation.map(move);
    const map = mapOf(diagnostic.fileName);
    if (!map || !diagnostic.startPosition || !diagnostic.endPosition) return moved;
    const from = map.rewritten.offsetOf(diagnostic.startPosition);
    const to = map.rewritten.offsetOf(diagnostic.endPosition);
    moved.pos = map.offset(from);
    // The end is after the last character, which can be the last one before an insertion
    moved.end = to > from ? Math.max(moved.pos, map.offset(to - 1) + 1) : moved.pos;
    moved.startPosition = map.original.positionOf(moved.pos);
    moved.endPosition = map.original.positionOf(moved.end);
    if (diagnostic.sourceLines) {
      moved.sourceLines = map.original.frame(moved.startPosition.line, moved.endPosition.line);
    }
    return moved;
  };
  return move;
}
