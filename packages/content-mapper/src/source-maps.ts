/**
 * Source maps of the build, back on the authored text.
 *
 * TypeScript emits the rewritten sources, so its maps point at lines the author never sees: a debugger stops, and a stack
 * trace points, some lines after the right one. {@link authoredSourceMaps} moves each position of a map with the edits
 * of its source, as {@link authoredPositions} does for the diagnostics.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyEdits } from "./plan.ts";
import { authoredPositions, linesOf, type RewrittenFile } from "./positions.ts";

/** What is read and changed in a map; TypeScript writes one for each source. */
export interface SourceMap {
  /** Paths of the sources. */
  sources: string[];
  /** Their text, with `inlineSources`. */
  sourcesContent?: string[];
  /** The positions, encoded. */
  mappings: string;
}

const DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Decode the numbers of a segment: base 64 digits, the lowest bits first, with a continuation bit in each digit and the
 * sign in the first one
 * @param segment - the encoded numbers
 * @returns the numbers
 */
function decode(segment: string): number[] {
  const values: number[] = [];
  let value = 0;
  let scale = 1;
  for (const char of segment) {
    const digit = DIGITS.indexOf(char);
    value += (digit & 31) * scale;
    scale *= 32;
    if (digit < 32) {
      values.push(value % 2 ? -Math.floor(value / 2) : value / 2);
      value = 0;
      scale = 1;
    }
  }
  return values;
}

/**
 * Encode a number of a segment
 * @param value - the number
 * @returns its digits
 */
function encode(value: number): string {
  let rest = value < 0 ? -value * 2 + 1 : value * 2;
  let digits = "";
  do {
    digits += DIGITS[(rest % 32) + (rest < 32 ? 0 : 32)];
    rest = Math.floor(rest / 32);
  } while (rest);
  return digits;
}

/**
 * Move the positions of a map
 * @param mappings - the encoded positions
 * @param move - the function moving a position of the source
 * @returns the encoded positions, on the authored text
 */
function moveMappings(mappings: string, move: ReturnType<typeof authoredPositions>): string {
  // Each number is relative to the one of the previous segment
  const from = { line: 0, character: 0 };
  let last = { line: 0, character: 0 };
  /**
   * Move a segment
   * @param segment - position in the output, source, line and character in the source, name
   * @returns the segment
   */
  const moveSegment = (segment: string): string => {
    const numbers = decode(segment);
    // Text of the output that comes from no source
    if (numbers.length < 4) return segment;
    from.line += numbers[2];
    from.character += numbers[3];
    const to = move(from);
    numbers[2] = to.line - last.line;
    numbers[3] = to.character - last.character;
    last = to;
    return numbers.map(encode).join("");
  };
  return mappings.replace(/[^,;]+/g, moveSegment);
}

/**
 * Create the map from a rewritten text to the authored one, for the tools that compile the rewritten text themselves
 * @param fileName - the authored file
 * @param file - its text and its edits
 * @returns the map, with a position for each word and each sign
 */
export function rewrittenSourceMap(
  fileName: string,
  file: RewrittenFile
): Required<SourceMap> & { version: 3; names: string[] } {
  const move = authoredPositions(file);
  let last = { line: 0, character: 0 };
  const mappings = linesOf(applyEdits(file.original, file.edits)).map((text, line) => {
    let column = 0;
    const segments: string[] = [];
    for (const { index } of text.matchAll(/[\w$]+|\s+|[^\w$\s]/g)) {
      const to = move({ line, character: index });
      // All of a generated line can be at the same place
      if (segments.length && to.line === last.line && to.character === last.character) continue;
      segments.push([index - column, 0, to.line - last.line, to.character - last.character].map(encode).join(""));
      column = index;
      last = to;
    }
    return segments.join(",");
  });
  return { version: 3, sources: [fileName], sourcesContent: [file.original], names: [], mappings: mappings.join(";") };
}

/**
 * Create the function that moves the source map of an emitted file, on its own or inlined, to the authored sources
 * @param files - the rewritten files, by name
 * @param commonDir - the folder the structure of the output is relative to
 * @returns the function, which gives back the text of any other file as it is
 */
export function authoredSourceMaps(
  files: ReadonlyMap<string, RewrittenFile>,
  commonDir: string
): (path: string, text: string) => string {
  /**
   * Find the source of a map
   * @param path - the emitted file
   * @param source - its source, as the map names it
   * @returns undefined when it was not rewritten
   */
  const sourceOf = (path: string, source: string): RewrittenFile | undefined => {
    // TypeScript file names always use "/", even on Windows
    const get = (file: string) => files.get(file.replace(/\\/g, "/"));
    if (source.startsWith("file:")) return get(fileURLToPath(source));
    // With `sourceRoot` or `mapRoot`, it is not relative to the emitted file
    return get(resolve(dirname(path), source)) ?? get(resolve(commonDir, source.replace(/^(\.\.\/)+/, "")));
  };
  /**
   * Move a map
   * @param path - the emitted file
   * @param text - the map
   * @returns the map
   */
  const moveMap = (path: string, text: string): string => {
    const map: SourceMap = JSON.parse(text);
    const file = sourceOf(path, map.sources[0]);
    if (!file) return text;
    map.mappings = moveMappings(map.mappings, authoredPositions(file));
    if (map.sourcesContent) map.sourcesContent = [file.original];
    return JSON.stringify(map);
  };
  return (path, text) => {
    if (path.endsWith(".map")) return moveMap(path, text);
    return text.replace(/(?<=\n\/\/# sourceMappingURL=data:application\/json;base64,)\S+(?=\s*$)/, map =>
      Buffer.from(moveMap(path, Buffer.from(map, "base64").toString())).toString("base64")
    );
  };
}
