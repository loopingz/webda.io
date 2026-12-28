import { suite, test } from "@webda/test";
import * as assert from "assert";
import { runWithInstanceStorage } from "../core/instancestorage.js";
import {
  DEFAULT_MAX_INPUT_DEPTH,
  DEFAULT_SANITIZE_OPTIONS,
  getSanitizeMode,
  InputTooDeep,
  DEFAULT_MAX_MARKDOWN_TIME,
  MarkdownTime,
  MarkdownTooComplex,
  isUnsafeKey,
  sanitizeInput,
  type SanitizeInputOptions,
  sanitizeMarkdown,
  type SanitizeModes,
  sanitizeString
} from "./sanitize.js";

/**
 * Parse a value nested in objects
 * @param levels - the number of objects
 * @param leaf - what the deepest one holds
 * @returns the value
 */
function chain(levels: number, leaf: string = '"R&D"'): any {
  return JSON.parse('{"a":'.repeat(levels) + leaf + "}".repeat(levels));
}

/**
 * Count the levels of a value nested in objects
 * @param value - the value
 * @returns the number of objects, and what the deepest one holds
 */
function measure(value: any): { levels: number; leaf: any } {
  let levels = 0;
  while (value !== null && typeof value === "object") {
    value = value.a;
    levels++;
  }
  return { levels, leaf: value };
}

/**
 * Run with application parameters
 * @param parameters - the parameters
 * @param callback - what to run
 * @returns what the callback returns
 */
function withParameters<T>(parameters: any, callback: () => Promise<T>): Promise<T> {
  const application = { getConfiguration: () => ({ parameters }) };
  return runWithInstanceStorage({ application } as any, callback);
}

/**
 * Run with a `maxInputDepth` parameter
 * @param maxInputDepth - the value of the parameter
 * @param callback - what to run
 * @returns what the callback returns
 */
function withMaxInputDepth<T>(maxInputDepth: any, callback: () => Promise<T>): Promise<T> {
  return withParameters({ maxInputDepth }, callback);
}

/**
 * Count the work done on the paths of the values: the items read by an array iterator (a path copied) and the
 * characters written by a join (a path written)
 * @param callback - what to run
 * @returns the count
 */
async function pathWork(callback: () => Promise<unknown>): Promise<number> {
  const iterator = Object.getPrototypeOf([][Symbol.iterator]());
  const { next } = iterator;
  const { join } = Array.prototype;
  let work = 0;
  iterator.next = function countedNext() {
    work++;
    return next.call(this);
  };
  Array.prototype.join = function countedJoin(separator?: string) {
    const joined = join.call(this, separator);
    work += joined.length;
    return joined;
  };
  try {
    await callback();
  } finally {
    iterator.next = next;
    Array.prototype.join = join;
  }
  return work;
}

/**
 * Count the characters copied by `String.prototype.slice`
 * @param callback - what to run
 * @returns the count
 */
async function slicedCharacters(callback: () => Promise<unknown>): Promise<number> {
  const { slice } = String.prototype;
  let characters = 0;
  String.prototype.slice = function countedSlice(start?: number, end?: number) {
    const sliced = slice.call(this, start, end);
    characters += sliced.length;
    return sliced;
  };
  try {
    await callback();
  } finally {
    String.prototype.slice = slice;
  }
  return characters;
}

/**
 * The mode of a path, by the definition: every pattern is compared with the whole path
 * @param modes - the modes per dotted path
 * @param path - the path
 * @returns the mode, undefined for the default
 */
function referenceMode(modes: SanitizeModes, path: string[]): string | undefined {
  const matching = Object.entries(modes)
    .filter(([, mode]) => ["none", "html", "markdown"].includes(mode))
    .map(([pattern, mode]) => ({ mode, segments: pattern.split(".") }))
    .map(({ mode, segments }) => {
      const deep = segments[segments.length - 1] === "**";
      return { mode, deep, segments: deep ? segments.slice(0, -1) : segments };
    })
    .filter(
      ({ deep, segments }) =>
        (deep ? segments.length <= path.length : segments.length === path.length) &&
        segments.every((segment, i) => segment === "*" || segment === path[i])
    );
  // The sort is stable: the first of the patterns of the same length stays first
  const deepest = matching.filter(({ deep }) => deep).sort((a, b) => b.segments.length - a.segments.length)[0];
  return (matching.find(({ deep }) => !deep) ?? deepest)?.mode;
}

/**
 * The sanitization by its definition: recursive, each value handled from its whole path
 * @param value - the value
 * @param options - the options
 * @param path - the path of the value
 * @returns the sanitized value
 */
async function referenceSanitize(value: any, options: SanitizeInputOptions, path: string[] = []): Promise<any> {
  if (Array.isArray(options.raw) && path.length > 0 && options.raw.includes(path.join("."))) {
    return value;
  }
  if (typeof value === "string") {
    const mode = referenceMode(options.modes ?? {}, path);
    return mode === "markdown" ? sanitizeMarkdown(value) : sanitizeString(value, mode);
  }
  if (Array.isArray(value)) {
    const copy = [];
    for (const [index, item] of value.entries()) {
      copy.push(await referenceSanitize(item, options, [...path, String(index)]));
    }
    return copy;
  }
  if (value === null || typeof value !== "object" || value instanceof Date) {
    return value;
  }
  const entries: [string, any][] = [];
  for (const [key, child] of Object.entries(value)) {
    if (!isUnsafeKey(key)) {
      entries.push([key, await referenceSanitize(child, options, [...path, key])]);
    }
  }
  const copy = Object.fromEntries(entries);
  return Object.getPrototypeOf(value) === null ? Object.setPrototypeOf(copy, null) : copy;
}

/**
 * Reproducible random choices
 */
class Random {
  /**
   * @param seed - the seed
   */
  constructor(private seed: number) {}

  /**
   * @param limit - the limit
   * @returns an integer from 0 to the limit, excluded
   */
  below(limit: number): number {
    this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((this.seed / 2 ** 32) * limit);
  }

  /**
   * @param choices - the choices
   * @returns one of them
   */
  pick<T>(choices: T[]): T {
    return choices[this.below(choices.length)];
  }

  /**
   * @param limit - the longest list, excluded
   * @param item - gives an item
   * @returns a list
   */
  list<T>(limit: number, item: () => T): T[] {
    return Array.from({ length: this.below(limit) }, item);
  }

  /**
   * @param depth - the levels it can nest
   * @returns a value a client could send, or a transport could build
   */
  value(depth: number): any {
    const kind = this.below(depth === 0 ? 4 : 10);
    if (kind < 3) {
      return this.pick(["", "plain", "R&D", "<b>x</b>", "a < b", "<i>`<b>`</i> [x](javascript:y)", "&lt;"]);
    }
    if (kind === 3) {
      return this.pick([null, undefined, 0, -1.5, true, false, new Date(0), [], {}] as any[]);
    }
    if (kind < 6) {
      return this.list(4, () => this.value(depth - 1));
    }
    const names = ["a", "b", "a.b", "", "*", "0", "<b>", "constructor", "toString"];
    const object = Object.fromEntries(this.list(5, () => [this.pick(names), this.value(depth - 1)]));
    return this.below(6) === 0 ? Object.setPrototypeOf(object, null) : object;
  }

  /**
   * @returns a path naming values of {@link value}
   */
  path(): string {
    return [this.pick(["a", "b", "*"]), ...this.list(3, () => this.pick(["a", "b", "*", "0", ""]))].join(".");
  }

  /**
   * @returns options naming some paths
   */
  options(): SanitizeInputOptions {
    const modes = this.list(5, () => [
      this.pick([this.path(), `${this.path()}.**`, "**"]),
      this.pick(["none", "html", "markdown", "text"])
    ]);
    return { modes: Object.fromEntries(modes), raw: this.below(2) === 0 ? this.list(3, () => this.path()) : undefined };
  }
}

/**
 * The sanitization of an input does an amount of work proportional to its size, whatever its shape
 */
@suite
class SanitizeCostTest {
  /** The same value nested twice deeper costs twice as much, with and without paths to follow */
  @test
  async workFollowsTheSize() {
    for (const options of [
      {},
      { raw: ["b"] },
      { modes: { "a.b": "none", "a.**": "none" } }
    ] as SanitizeInputOptions[]) {
      const single = await pathWork(() => sanitizeInput(chain(400), options));
      const double = await pathWork(() => sanitizeInput(chain(800), options));
      assert.ok(double <= single * 2 + 100, `${single} then ${double} with ${JSON.stringify(options)}`);
    }
  }

  /** The edits of a Markdown text are applied in one pass */
  @test
  async markdownEditsAreAppliedOnce() {
    const paragraph = "<b>\n\n";
    await sanitizeMarkdown(paragraph);
    const single = await slicedCharacters(() => sanitizeMarkdown(paragraph.repeat(200)));
    const double = await slicedCharacters(() => sanitizeMarkdown(paragraph.repeat(400)));
    assert.ok(double <= single * 2 + 100, `${single} then ${double}`);
    assert.strictEqual(await sanitizeMarkdown("a <b> c [d](javascript:e) f"), "a &lt;b> c [d](#) f");
  }

  /** A Markdown text that takes too long to parse is refused, the parser being stopped */
  @test
  async markdownTimeIsLimited() {
    const refused = (err: any) =>
      err instanceof MarkdownTooComplex && err.getResponseCode() === 400 && /more than 50 ms/.test(err.message);
    await withParameters({ maxMarkdownTime: 50 }, async () => {
      // Minutes without the limit
      await assert.rejects(() => sanitizeMarkdown("* http://a**".repeat(20000)), refused);
      await assert.rejects(() => sanitizeInput({ a: ">".repeat(200000) }, { modes: { a: "markdown" } }), refused);
      // The next text is parsed as usual
      assert.strictEqual(await sanitizeMarkdown("a <b> c"), "a &lt;b> c");
    });
  }

  /** The texts sanitized together share the time */
  @test
  async markdownTimeIsShared() {
    const texts = Array(5000).fill("> ".repeat(2000));
    await withParameters({ maxMarkdownTime: 50 }, async () => {
      await assert.rejects(() => sanitizeInput({ texts }, { modes: { "texts.*": "markdown" } }), MarkdownTooComplex);
      const time = new MarkdownTime();
      await assert.rejects(async () => {
        for (const text of texts) await sanitizeString(text, "markdown", time);
      }, MarkdownTooComplex);
      // Nothing is parsed once the time is spent
      await assert.rejects(() => sanitizeString("a", "markdown", time), MarkdownTooComplex);
      assert.strictEqual(await sanitizeString("a", undefined, time), "a");
    });
  }

  /** The default limit applies without a valid parameter, and an error of the parser is not hidden */
  @test
  async markdownTimeDefaults() {
    assert.strictEqual(new MarkdownTime().max, DEFAULT_MAX_MARKDOWN_TIME);
    for (const maxMarkdownTime of [0, -1, "10"]) {
      await withParameters({ maxMarkdownTime }, async () =>
        assert.strictEqual(new MarkdownTime().max, DEFAULT_MAX_MARKDOWN_TIME)
      );
    }
    const failure = new Error("parser");
    assert.throws(
      () =>
        new MarkdownTime().run(() => {
          throw failure;
        }),
      failure
    );
  }

  /** An input nesting more than the limit is refused, whatever its depth, and never overflows the stack */
  @test
  async depthIsLimited() {
    assert.strictEqual(DEFAULT_MAX_INPUT_DEPTH, 1000);
    assert.deepStrictEqual(measure(await sanitizeInput(chain(1000))), { levels: 1000, leaf: "R&amp;D" });
    for (const input of [chain(1001), chain(100000), JSON.parse("[".repeat(1001) + "]".repeat(1001))]) {
      await assert.rejects(
        () => sanitizeInput(input),
        (err: any) =>
          err instanceof InputTooDeep &&
          err.getResponseCode() === 400 &&
          err.message === "Input nests more than 1000 levels"
      );
    }
    const loop: any = {};
    loop.a = loop;
    await assert.rejects(() => sanitizeInput(loop), InputTooDeep);
    // A value that is kept as sent is not walked
    assert.strictEqual(measure((await sanitizeInput({ kept: chain(2000) }, { raw: ["kept"] })).kept).levels, 2000);
  }

  /** The application sets the limit; a value that is not a limit leaves the default */
  @test
  async depthIsConfigurable() {
    await withMaxInputDepth(3, async () => {
      assert.strictEqual(measure(await sanitizeInput(chain(3))).levels, 3);
      await assert.rejects(() => sanitizeInput(chain(4)), /Input nests more than 3 levels/);
    });
    await withMaxInputDepth(100000, async () => {
      const deep = await sanitizeInput(chain(100000), { modes: { "a.**": "markdown" } });
      assert.deepStrictEqual(measure(deep), { levels: 100000, leaf: "R&D" });
    });
    for (const invalid of [undefined, null, 0, -1, NaN, "10"]) {
      await withMaxInputDepth(invalid, async () => {
        await assert.rejects(() => sanitizeInput(chain(1001)), /more than 1000 levels/);
      });
    }
  }

  /** The result is the one of the definition, for random values and options */
  @test
  async sameAsTheDefinition() {
    const random = new Random(42);
    let sanitized = 0;
    for (let i = 0; i < 3000; i++) {
      const value = random.value(6);
      const options = random.options();
      const result = await sanitizeInput(value, { ...DEFAULT_SANITIZE_OPTIONS, ...options });
      assert.deepStrictEqual(result, await referenceSanitize(value, options), JSON.stringify({ value, options }));
      const path = random.path().split(".");
      assert.strictEqual(getSanitizeMode(options.modes, path), referenceMode(options.modes, path));
      sanitized += JSON.stringify(result) === JSON.stringify(value) ? 0 : 1;
    }
    assert.ok(sanitized > 500, `${sanitized} values changed`);
  }

  /** What JSON cannot hold goes through as before: the holes of an array, an instance, a deep mode at the root */
  @test
  async specialValues() {
    const holes = ["<b>x</b>", , "y"];
    const copy = await sanitizeInput(holes);
    assert.ok(!(1 in copy) && copy.length === 3 && copy[0] === "x");
    assert.strictEqual(holes[0], "<b>x</b>");
    const date = new Date(0);
    assert.strictEqual(await sanitizeInput(date), date);
    assert.strictEqual(await sanitizeInput("R&D"), "R&amp;D");
    assert.strictEqual(await sanitizeInput("R&D", { modes: { "**": "none" } }), "R&D");
  }
}
export { SanitizeCostTest };
