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

const EXCLAMATION = 33;
const PARENTHESIS = 40;
const COLON = 58;
const LESS_THAN = 60;
const GREATER_THAN = 62;
const BRACKET = 91;
const BACKSLASH = 92;
const CLOSING_BRACKET = 93;
const BACKTICK = 96;

/**
 * Work of a text, however short
 */
const TEXT_WORK = 6000;

/**
 * Work of an image for each token in it
 */
const IMAGE_WORK = 35;

/**
 * The inline content of a paragraph
 */
class Paragraph {
  /** What it took to read it, without the work that depends on the whole paragraph */
  private work = 0;
  /** Characters */
  private length = 0;
  /** Bytes the parser keeps for it */
  private memory = 0;
  /** What can separate two texts */
  private separators = 0;
  /** Events of the parser */
  private events = 0;
  /** What can be looked for until the end of the paragraph, and not found */
  private scans = 0;
  /** Lengths of the runs of backticks: only the last run of each length can miss its end */
  private readonly runs = new Set<number>();
  /** Upper bound of the `[` still open */
  private open = 0;
  /** The `![` among them */
  private openImages = 0;
  /**
   * The last `[` of the open ones, true for `![`: the next `]` closes them for sure, as nothing since them can hide it
   */
  private closable: boolean[] = [];
  /** Length of the run of backticks that can have started a code span */
  private code = 0;
  /** What the end of this code span makes closable again */
  private closableBefore: boolean[] = [];
  /** The `](` whose destination is not closed */
  private destinations = 0;
  /** Where the last destination starts */
  private destinationStart = -1;
  /** Where it ends, -1 while it is read */
  private destinationEnd = -1;
  /** The `(` open in the destination */
  private parentheses = 0;
  /** Position after the last character that is not white space */
  private lastText = -1;

  /**
   * Read a character that is not the end of a line
   * @param value - the text
   * @param position - its position
   * @returns the position after what was read
   */
  read(value: string, position: number): number {
    const code = value.charCodeAt(position);
    let end = position + 1;
    // Each `]` reads its label again, each `](` its destination
    this.work += 1.5 * this.open + (this.destinationEnd < 0 ? 12 * this.destinations : 0);
    if (code === SPACE || code === TAB) {
      this.endDestination();
      return end;
    }
    switch (code) {
      case 42:
      case 95:
        this.addToken(0, 4, 200);
        break;
      case EXCLAMATION:
        this.addToken(0, 4, 200);
        this.work += 100;
        break;
      case 38:
        this.addToken(1, 14, 1700);
        break;
      case PARENTHESIS:
        this.openParenthesis(value, position);
        break;
      case 41:
        if (value.charCodeAt(position - 1) !== BACKSLASH) this.closeParenthesis();
        break;
      case LESS_THAN: {
        this.addToken(1, 8, 1200);
        this.hide();
        const next = value.charCodeAt(end);
        // <! and <?
        if (next === EXCLAMATION || next === 63) this.scans++;
        break;
      }
      case BACKSLASH:
        this.addToken(1, 8, 1700);
        this.hide();
        // The run of backticks after an escaped one is shorter than the ones that could close it
        if (value.charCodeAt(end) === BACKTICK) this.scans++;
        break;
      case BRACKET:
        this.addToken(1, 10, 800);
        this.openLabel(value.charCodeAt(position - 1) === EXCLAMATION);
        break;
      case CLOSING_BRACKET:
        // A link or a definition
        if (value.charCodeAt(end) === PARENTHESIS || value.charCodeAt(end) === COLON) this.addToken(1, 25, 6800);
        else this.addToken(1, 10, 800);
        this.closeLabel();
        break;
      case BACKTICK:
        while (value.charCodeAt(end) === BACKTICK) end++;
        this.readBackticks(end - position);
        break;
    }
    this.lastText = end;
    return end;
  }

  /**
   * End a line
   * @param length - its characters
   */
  endLine(length: number): void {
    this.addToken(1, 6, 0);
    this.length += length;
    this.endDestination();
  }

  /**
   * The estimate of the whole paragraph
   * @returns its work, and the bytes the parser keeps for it
   */
  end(): Omit<MarkdownCost, "depth"> {
    const { length, separators, events, runs } = this;
    return {
      work: this.work + 0.17 * separators * events + 12 * (this.scans + runs.size) * length,
      memory: this.memory
    };
  }

  /**
   * Count something that can be more than text
   * @param separators - the texts it can separate from the next one
   * @param events - the events it can give, with the text before it
   * @param memory - the bytes of these events
   */
  private addToken(separators: number, events: number, memory: number): void {
    this.memory += memory;
    this.separators += separators;
    this.events += events;
    // Each image goes through what it contains
    this.work += IMAGE_WORK * this.openImages;
  }

  /**
   * Read a white space: it ends the destination of a link, unless it is before it
   */
  private endDestination(): void {
    if (this.destinationEnd < 0 && this.lastText > this.destinationStart) this.destinationEnd = this.lastText;
  }

  /**
   * Read a `(`: it can start the destination of a link, or its title, looked for until the end of the paragraph
   * @param value - the text
   * @param position - its position
   */
  private openParenthesis(value: string, position: number): void {
    if (value.charCodeAt(position - 1) === CLOSING_BRACKET) {
      if (this.destinationEnd >= 0) this.destinations = 0;
      this.destinations++;
      this.destinationStart = position + 1;
      this.destinationEnd = -1;
      this.parentheses = 0;
    } else if (this.destinationEnd < 0) {
      this.parentheses++;
    } else if (this.lastText === this.destinationEnd) {
      this.scans += this.destinations;
    } else if (this.lastText < position && value.charCodeAt(this.lastText - 1) === GREATER_THAN) {
      // After a destination in `<>`
      this.scans++;
    }
  }

  /**
   * Read a `)`: it can end a link
   */
  private closeParenthesis(): void {
    if (this.destinationEnd >= 0) return;
    if (this.parentheses > 0) {
      this.parentheses--;
    } else if (this.destinations > 0) {
      this.destinations--;
    }
  }

  /**
   * Read a `[`
   * @param image - it is the one of `![`
   */
  private openLabel(image: boolean): void {
    this.open++;
    if (image) this.openImages++;
    this.closable.push(image);
  }

  /**
   * Read a `]`
   */
  private closeLabel(): void {
    this.work += IMAGE_WORK * this.openImages;
    if (this.closable.length > 0) {
      this.open--;
      if (this.closable.pop()) this.openImages--;
    }
  }

  /**
   * Something can hide the next `]`: a `[` read before is open until the end of the paragraph
   */
  private hide(): void {
    this.closable = [];
    this.code = 0;
  }

  /**
   * Read a run of backticks
   * @param size - its length
   */
  private readBackticks(size: number): void {
    // A code span takes two of them
    this.addToken(0.5, 5, 1500);
    this.runs.add(size);
    const closes = this.code === size;
    const before = this.closableBefore;
    const { closable } = this;
    this.hide();
    if (closes) {
      this.closable = before;
    } else {
      this.code = size;
      this.closableBefore = closable;
    }
  }
}

/**
 * Estimate, in one pass over a Markdown text, what makes the parse of micromark superlinear
 *
 * It is not a parser: it counts a little more than what a real one finds, code blocks included. The weights come from
 * the measured time and memory of random texts. The parser is quadratic in:
 * - the block quotes and list items open on a line, each line walking through all of them;
 * - the inline tokens of a paragraph, as joining the texts between two of them moves all the next ones, the links in
 *   links, and what is not closed (comments, code spans, titles), looked for until the end of the paragraph;
 * - the lines that close a list or underline a heading, as each one copies what was parsed before.
 * @param value - the text
 * @param maxDepth - the block quotes and list items a line can open: the measure stops at the first line over it
 * @returns the estimate
 */
export function measureMarkdown(value: string, maxDepth: number): MarkdownCost {
  let depth = 0;
  let work = TEXT_WORK + 40 * value.length;
  let memory = 20 * value.length;
  // Upper bound of the block quotes and list items still open
  let open = 0;
  let openQuotes = 0;
  let parsed = 0;
  let afterBlank = true;
  let lastColumn = 0;
  // The current paragraph
  let paragraph = new Paragraph();
  /**
   * Add the cost of the paragraph that ends
   */
  const endParagraph = function endParagraph() {
    const cost = paragraph.end();
    work += cost.work;
    memory += cost.memory;
    paragraph = new Paragraph();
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
    // A heading or a definition holds more than a text
    parsed += (code === 35 || code === BRACKET ? 6 : 3) + 4 * markers;
    memory += (blank ? 1200 : 800) + 4500 * markers;
    // The start of a paragraph or a heading
    if (!blank && (afterBlank || markers > 0 || code === 35)) memory += 4800;
    if (bullet || (blank && markers === 0)) {
      endParagraph();
    }
    // A `-` alone was read as a list item
    let underline = blank ? items === 1 && !afterBlank : code === 61 || code === 45;
    while (position < value.length) {
      code = value.charCodeAt(position);
      if (code === LINE_FEED || code === CARRIAGE_RETURN) break;
      position = paragraph.read(value, position);
      underline &&= code === 61 || code === 45 || code === SPACE || code === TAB;
    }
    position += code === CARRIAGE_RETURN && value.charCodeAt(position + 1) === LINE_FEED ? 2 : 1;
    paragraph.endLine(position - start);
    const quotes = markers - items;
    const closedQuotes = blank ? Math.max(0, openQuotes - quotes) : 0;
    if (underline) {
      work += 6 * parsed;
      memory += 3500;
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
  // What is kept has to be built and collected
  return { depth, work: work + 0.4 * memory, memory };
}
