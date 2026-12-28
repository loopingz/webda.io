/**
 * What {@link measureMarkdown} found in a Markdown text
 */
export type MarkdownCost = {
  /**
   * An upper bound of the block quotes and list items open on one line. The measure stops at the first line over the
   * limit it was given
   */
  depth: number;
  /**
   * An estimate of the work of the parser: a unit takes about 5 ns
   */
  work: number;
  /**
   * An estimate of the bytes the parser keeps until it is done
   */
  memory: number;
};

const TAB = 9;
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;
const SPACE = 32;

/**
 * Whether a character ends a list marker: a space, a tab, or the end of the line or of the text
 * @param code - the character, NaN after the end of the text
 * @returns true when it does
 */
function endsMarker(code: number): boolean {
  return code === SPACE || code === TAB || code === LINE_FEED || code === CARRIAGE_RETURN || Number.isNaN(code);
}

/**
 * The end of the list marker (`-`, `*`, `+`, `1.` or `1)`) at a position
 * @param value - the text
 * @param position - the position
 * @returns the position after the marker, -1 when there is none
 */
function listMarkerEnd(value: string, position: number): number {
  let end = position;
  let code = value.charCodeAt(end);
  if (code >= 48 && code <= 57) {
    // CommonMark takes 9 digits
    while (code >= 48 && code <= 57 && end < position + 10) {
      code = value.charCodeAt(++end);
    }
    if (end > position + 9 || (code !== 46 && code !== 41)) return -1;
  } else if (code !== 45 && code !== 42 && code !== 43) {
    return -1;
  }
  return endsMarker(value.charCodeAt(end + 1)) ? end + 1 : -1;
}

/**
 * The start of a line: its indentation and its markers of block quotes and list items
 */
type LinePrefix = {
  /** Where the content starts */
  end: number;
  /** Block quote and list markers */
  markers: number;
  /** List markers */
  items: number;
  /** Columns of white space before the first list marker */
  column: number;
  /** Columns of white space */
  spaces: number;
  /** The line starts with a bullet that ends the paragraph before it */
  bullet: boolean;
};

/**
 * Read the start of a line
 * @param value - the text
 * @param start - the start of the line
 * @param maxDepth - markers after which the rest is not read
 * @returns what it holds
 */
function readPrefix(value: string, start: number, maxDepth: number): LinePrefix {
  const prefix: LinePrefix = { end: start, markers: 0, items: 0, column: 0, spaces: 0, bullet: false };
  while (prefix.markers <= maxDepth) {
    const code = value.charCodeAt(prefix.end);
    if (code === SPACE || code === TAB) {
      prefix.spaces += code === TAB ? 4 : 1;
      prefix.end++;
      continue;
    }
    if (code === 62) {
      prefix.end++;
    } else {
      const end = listMarkerEnd(value, prefix.end);
      if (end < 0) break;
      if (prefix.items++ === 0) {
        prefix.column = prefix.spaces;
        // With 4 spaces it can be the text of the paragraph
        prefix.bullet = prefix.markers === 0 && prefix.spaces < 4 && !(code >= 48 && code <= 57);
      }
      prefix.end = end;
    }
    prefix.markers++;
  }
  return prefix;
}

/**
 * Estimate, in one pass over a Markdown text, what makes the parse of micromark superlinear
 *
 * It is not a parser: it counts a little more than what a real one finds, code blocks included. The weights come from
 * the measured time and memory of random texts. The parser is quadratic in:
 * - the block quotes and list items open on a line, each line walking through all of them;
 * - the emphasis sequences and the other inline tokens of a paragraph, compared with each other, and the comments and
 *   declarations that are not closed, looked for until the end of the paragraph;
 * - the lines that close a list or underline a heading, as each one copies what was parsed before.
 * @param value - the text
 * @param maxDepth - the block quotes and list items a line can open: the measure stops at the first line over it
 * @returns the estimate
 */
export function measureMarkdown(value: string, maxDepth: number): MarkdownCost {
  let depth = 0;
  let work = 50 * value.length;
  let memory = 20 * value.length;
  // Upper bound of the block quotes and list items still open
  let open = 0;
  let openQuotes = 0;
  let parsed = 0;
  let afterBlank = true;
  let lastColumn = 0;
  // The current paragraph
  let sequences = 0;
  let tokens = 0;
  let declarations = 0;
  let length = 0;
  /**
   * Add the work of the paragraph that ends
   */
  const endParagraph = function endParagraph() {
    memory += 2500 * (sequences + tokens);
    work += 9 * sequences ** 2 + (sequences + tokens) ** 2 + 12 * declarations * length;
    sequences = tokens = declarations = length = 0;
  };
  for (let position = 0; position < value.length;) {
    const start = position;
    const { end, markers, items, column, spaces, bullet } = readPrefix(value, position, maxDepth);
    position = end;
    let code = value.charCodeAt(position);
    const blank = position >= value.length || code === LINE_FEED || code === CARRIAGE_RETURN;
    // A list item continues with 2 columns at least, and a blank line continues all of them
    const reached = markers + Math.min(open, Math.max(0, spaces - markers) >> 1);
    const walked = blank ? Math.max(open, markers) : reached;
    depth = Math.max(depth, walked);
    if (depth > maxDepth) {
      return { depth, work, memory };
    }
    work += (walked + 1) ** 2;
    parsed += 3 + 4 * markers;
    memory += 800 + 4000 * markers + (afterBlank && !blank ? 4000 : 0);
    if (bullet || (blank && markers === 0)) {
      endParagraph();
    }
    let underline = !blank && (code === 61 || code === 45);
    let sequence = 0;
    for (; position < value.length; position++) {
      code = value.charCodeAt(position);
      if (code === LINE_FEED || code === CARRIAGE_RETURN) break;
      if (code === 42 || code === 95) {
        if (sequence !== code) sequences++;
        sequence = code;
      } else {
        sequence = 0;
        // & < [ \ ] `
        if (code === 38 || code === 60 || code === 91 || code === 92 || code === 93 || code === 96) tokens++;
        if (code === 60) {
          const next = value.charCodeAt(position + 1);
          // <! and <?
          if (next === 33 || next === 63) declarations++;
        }
      }
      underline &&= code === 61 || code === 45 || code === SPACE || code === TAB;
    }
    position += code === CARRIAGE_RETURN && value.charCodeAt(position + 1) === LINE_FEED ? 2 : 1;
    length += position - start;
    // The end of the line
    tokens++;
    const quotes = markers - items;
    const closedQuotes = blank ? Math.max(0, openQuotes - quotes) : 0;
    if (underline) {
      work += 6 * parsed;
    } else if (open > 0) {
      if (blank ? markers > 0 : !afterBlank && reached < open) {
        work += 3 * parsed;
      } else if (items > 1 || (items > 0 && column < lastColumn)) {
        work += 2 * parsed;
      } else if (closedQuotes > 0 || (afterBlank && !blank && reached < open && quotes === 0)) {
        work += parsed;
      }
    }
    if (blank) {
      // It ends the block quotes, and continues the lists
      open = Math.max(open - closedQuotes, reached);
      openQuotes = quotes;
    } else {
      // Without a blank line before it, a line can continue the paragraph of what it does not reach
      open = afterBlank ? reached : Math.max(open, reached);
      openQuotes = afterBlank ? quotes : Math.max(openQuotes, quotes);
    }
    if (items > 0) lastColumn = column;
    afterBlank = blank;
  }
  endParagraph();
  return { depth, work, memory };
}
