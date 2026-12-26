/**
 * Turns the plan's offset-based {@link Edit}s into content-mapper span maps.
 *
 * The plan model was already the right shape for this: an edit is
 * `[start, end) -> text`, and a span mapping is
 * `[virtualStart, virtualLength, originalStart, originalLength, kind]`. Untouched
 * regions between edits become `Verbatim` spans, which is what makes diagnostics,
 * hover and rename land on the authored text unchanged.
 *
 * Three cases:
 *
 * - **gap** (no edit) — `Verbatim`, identical length. Positions are unchanged, so
 *   every existing column outside a rewritten region is exact.
 * - **replacement** — the identifier is re-found in the generated text and mapped
 *   `Verbatim` (equal length, so it stays rename-safe), as is what the generator
 *   copied from the authored text; the surrounding generated text is `Atom`, which
 *   keeps diagnostics anchored on the declaration.
 * - **pure insertion** (`start === end`) — `Atom` on the construct that caused it, for
 *   the diagnostics only: no hover nor rename goes there. This is where the build
 *   reports them too ({@link ./positions.ts}). Unmapped when the edit names no construct:
 *   TypeScript then shows the generated snippet.
 */
import { appliedEdits, type Edit, type EditOrigin } from "./plan.ts";

/** `[virtualStart, virtualLength, originalStart, originalLength, kind, features?]` */
export type SpanMapping = [number, number, number, number, number, number?];

/** Mirrors the protocol's `SpanMapKind`. */
export const SpanMapKind = {
  /** Same length and content in both texts. */
  Verbatim: 0,
  /** Corresponding, but different length or content. */
  Atom: 1,
  /** Corresponding, and diagnostics display the original text. */
  Alias: 2
} as const;

/** `SpanMapFeature` of a span that only the diagnostics use: they ignore the features. */
const DIAGNOSTICS_ONLY = 0;

/** Result of splicing a plan into one file. */
export interface MappedText {
  /**
   * Text
   */
  text: string;
  /**
   * Mappings
   */
  mappings: SpanMapping[];
}

const IDENT = /[A-Za-z_$][\w$]*/;

/**
 * Parts of a replacement that are in the authored text too: the name the edit is about, and what it copies
 * @param original - authored file text
 * @param edit - the replacement
 * @returns the parts, in order
 */
function authoredParts(original: string, edit: Edit): Omit<EditOrigin, "copied">[] {
  const copies = (edit.origins ?? []).filter(origin => origin.copied);
  const anchor = edit.anchor ?? edit.start;
  const match = IDENT.exec(original.slice(anchor, edit.end));
  if (!match) return copies;
  const name = { at: edit.text.indexOf(match[0]), length: match[0].length, start: anchor + match.index };
  const [first] = copies;
  // A name met in a copy, or after it, is already mapped
  if (name.at < 0 || (first && (name.at + name.length > first.at || name.start + name.length > first.start))) {
    return copies;
  }
  return [name, ...copies];
}

/**
 * Map an insertion to what caused it
 * @param original - authored file text
 * @param edit - the insertion
 * @param at - its offset in the generated text
 * @returns its spans, none when what caused it is unknown
 */
function insertedParts(original: string, edit: Edit, at: number): SpanMapping[] {
  if (edit.anchor === undefined) return [];
  const spans: SpanMapping[] = [];
  let end = 0;
  /**
   * Map the text up to an offset
   * @param to - the offset in the insertion
   * @param start - what it is for, in the authored text
   */
  const add = (to: number, start: number) => {
    if (to > end) {
      // The whole name, or one character of anything else
      const name = /^[A-Za-z_$][\w$]*|/.exec(original.slice(start))![0] || original[start] || "";
      spans.push([at + end, to - end, start, name.length, SpanMapKind.Atom, DIAGNOSTICS_ONLY]);
    }
    end = to;
  };
  for (const origin of edit.origins ?? []) {
    add(origin.at, edit.anchor);
    add(origin.at + origin.length, origin.start);
  }
  add(edit.text.length, edit.anchor);
  return spans;
}

/**
 * Apply edits and record the span map in one pass.
 * @param original - authored file text
 * @param edits - this file's edits, any order
 * @returns generated text plus its span map
 */
export function buildMappedText(original: string, edits: Edit[]): MappedText {
  const mappings: SpanMapping[] = [];
  let out = "";
  let cursor = 0;

  const verbatim = (oStart: number, len: number) => {
    if (len <= 0) return;
    mappings.push([out.length, len, oStart, len, SpanMapKind.Verbatim]);
    out += original.slice(oStart, oStart + len);
  };

  for (const edit of appliedEdits(edits)) {
    verbatim(cursor, edit.start - cursor);

    if (edit.start === edit.end) {
      mappings.push(...insertedParts(original, edit, out.length));
      out += edit.text;
      cursor = edit.end;
      continue;
    }

    /**
     * Map a part to the whole of what is replaced
     * @param from - its start in the replacement
     * @param to - its end
     */
    const atom = (from: number, to: number) => {
      if (to > from) {
        mappings.push([out.length + from, to - from, edit.start, edit.end - edit.start, SpanMapKind.Atom]);
      }
    };
    let end = 0;
    for (const part of authoredParts(original, edit)) {
      atom(end, part.at);
      // Equal-length verbatim span: the only kind that is edit-safe, so rename works.
      mappings.push([out.length + part.at, part.length, part.start, part.length, SpanMapKind.Verbatim]);
      end = part.at + part.length;
    }
    atom(end, edit.text.length);

    out += edit.text;
    cursor = edit.end;
  }

  verbatim(cursor, original.length - cursor);
  return { text: out, mappings };
}
