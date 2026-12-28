import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { runWithInstanceStorage } from "../core/instancestorage.js";
import { runWithContext } from "./execution.js";
import {
  DEFAULT_MAX_MARKDOWN_LENGTH,
  getMarkdownBudget,
  MARKDOWN_STREAM_PERIOD,
  MarkdownBudget,
  MarkdownPace,
  MarkdownTimeout,
  MarkdownTooComplex,
  MAX_MARKDOWN_DEPTH,
  MAX_MARKDOWN_MEMORY,
  MAX_MARKDOWN_WORK,
  renewMarkdownBudget,
  shareMarkdownBudget
} from "./markdownbudget.js";
import { measureMarkdown } from "./markdowncost.js";
import { AsyncQueue } from "../core/asyncqueue.js";
import { OperationCancelledError } from "../errors/errors.js";
import { sanitizeInput, sanitizeMarkdown, sanitizeString } from "./sanitize.js";
import { withoutMarkdownClock } from "../test/markdown.js";

const SECTION =
  "## A section\n\nSome *text* with a [link](https://webda.io/docs) and `code`, long enough to look like a real " +
  "paragraph of a documentation, on\ntwo lines. It says **important** things, twice over.\n\n- a first item\n- a " +
  "second one with _emphasis_\n  - and a nested one\n\n> a quote\n\n1. one\n2. two\n\n```ts\nconst a: Array<string> = " +
  "[1, 2];\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nAnother paragraph follows here, with nothing special in it: only " +
  "words, words and more words, as most of the texts have. It has a few sentences. None of them is long.\n\n";

/**
 * Repeat a text up to a length
 * @param text - the text
 * @param length - the length
 * @returns the repeated text
 */
const fill = (text: string, length: number) => text.repeat(Math.ceil(length / text.length));

/**
 * Check the error of a refused text
 * @param message - what its message is
 * @returns the check
 */
const refused = (message: RegExp) => (err: any) => {
  assert.ok(err instanceof MarkdownTooComplex, err);
  assert.strictEqual(err.getResponseCode(), 400);
  assert.match(err.message, message);
  return true;
};

@suite
class MarkdownCostTest {
  @test
  depthIsTheMostABlockCanOpen() {
    for (const [text, depth] of [
      ["", 0],
      ["a", 0],
      ["> a", 1],
      [">>> a", 3],
      ["> - 1. a", 3],
      ["- a\n  - b\n    - c", 3],
      ["123456789) a", 1],
      // Not a marker
      ["1234567890) a", 0],
      ["1.5 a", 0],
      ["12", 0],
      ["-a *b* +c", 0],
      ["-", 1],
      ["-\r\n", 1],
      ["\t-\ta", 1],
      // A blank line continues the lists, and ends the block quotes
      ["- - a\n\n", 2],
      ["> > a\n\n    b", 2],
      ["> a\n\nb\n\n    c", 1]
    ] as [string, number][]) {
      assert.strictEqual(measureMarkdown(text, 100).depth, depth, JSON.stringify(text));
    }
    // The first line over the limit is enough
    assert.strictEqual(measureMarkdown(">".repeat(1000000), 100).depth, 101);
  }

  @test
  workFollowsWhatIsQuadratic() {
    const work = (text: string) => measureMarkdown(text, 100).work;
    // The memory follows the size
    const memory = (text: string) => measureMarkdown(text, 100).memory;
    assert.ok(Math.abs(memory("a\n\n".repeat(20000)) / memory("a\n\n".repeat(10000)) - 2) < 0.1);
    // Twice the text, four times the work
    for (const text of [
      "a_b <b> ",
      "[a][b]",
      "*a* &amp;",
      "`a` ",
      // Looked for until the end of the paragraph
      "\\`` ",
      "[a](b[a](b",
      "[a](b (",
      "[a]( b (",
      "[a](b\\) (",
      "[a](<b c> (",
      "[a](b(c) (",
      // Links and images in each other
      "![a`b",
      "[a <b> ",
      "<!--",
      "<?",
      "a\n=\n",
      "a\r\n---\r\n",
      "a\n-\n",
      "> a\n> - \n",
      "- \n- ",
      "- a\n  - b\n",
      "+ 2. a\n",
      "> a\nb\n",
      "- a\n\nb\n\n"
    ]) {
      const ratio = work(text.repeat(40000)) / work(text.repeat(20000));
      assert.ok(ratio > 3.5, `${JSON.stringify(text)}: ${ratio}`);
    }
    // ...and twice the work when the paragraphs are short
    for (const text of ["*a_ [b](c)\n\n", "a <!-- b\n\n", "- *a* b\n", "# a\n\n"]) {
      const ratio = work(text.repeat(40000)) / work(text.repeat(20000));
      assert.ok(ratio < 2.1, `${JSON.stringify(text)}: ${ratio}`);
    }
    // A `-` alone under a text is a heading, like `=`
    assert.ok(work("a\n-\n".repeat(1000)) > work("a\n=\n".repeat(1000)));
    // The title of a link can only follow a destination that is not closed
    const closed = work("[a](b(c)) (".repeat(1000));
    for (const open of ["[a](b(c) (", "[a]( bcd (", "[a](bcd\n(", "[a](b\\) (", "[a](<b c> ("]) {
      assert.ok(work(open.repeat(1000)) > 2 * closed, open);
    }
    // Only what is still open counts
    const closedImages = work("![`a`](b) ".repeat(1000));
    assert.ok(work("![`a](b) ".repeat(1000)) > 2 * closedImages);
    assert.ok(work("![a [b] `c](b) ".repeat(1000)) > 2 * closedImages);
    // Each length of a run of backticks can miss its end
    const runs = (size: (i: number) => number) =>
      work(Array.from({ length: 200 }, (_, i) => "`".repeat(size(i)) + " a").join(" ") + "a".repeat(20000));
    assert.ok(runs(i => i + 1) > 10 * runs(() => 100));
  }
}

@suite
class MarkdownBudgetTest {
  /**
   * Run in a request of its own, where only the estimate refuses a text
   * @param callback - what to run
   * @param parameters - the parameters of the application
   * @returns what the callback returns
   */
  request<T>(callback: () => Promise<T>, parameters: any = {}): Promise<T> {
    return withoutMarkdownClock(() => this.requestWithClock(callback, parameters));
  }

  /**
   * Run in a request of its own
   * @param callback - what to run
   * @param parameters - the parameters of the application
   * @returns what the callback returns
   */
  requestWithClock<T>(callback: () => Promise<T>, parameters: any = {}): Promise<T> {
    const application = { getConfiguration: () => ({ parameters }) };
    return runWithInstanceStorage({ application } as any, () => runWithContext({} as any, callback)) as Promise<T>;
  }

  @test
  async aTextIsRefusedBeforeItIsParsed() {
    await this.request(async () => {
      const depth = new RegExp(`^Markdown nests more than ${MAX_MARKDOWN_DEPTH} block quotes and lists on a line$`);
      for (const text of [">", "> ", "- ", "1. "]) {
        await assert.rejects(() => sanitizeMarkdown(fill(text, 10000)), refused(depth));
        await sanitizeMarkdown(text.repeat(MAX_MARKDOWN_DEPTH) + "a");
        await assert.rejects(() => sanitizeMarkdown(text.repeat(MAX_MARKDOWN_DEPTH + 1) + "a"), refused(depth));
      }
      for (const text of ["a_b <b> ", "[a][b]", "!<!--", "a\n=\n", "- \n- ", "a\n\n".repeat(2)]) {
        await assert.rejects(
          () => sanitizeMarkdown(fill(text, 250000)),
          refused(/^Markdown has too many lists, lines or delimiters$/)
        );
      }
    });
  }

  @test
  async longDocumentsAreAccepted() {
    await this.request(async () => {
      const row = "| `max_size` | `number` | The *size* of a [page](https://webda.io/a_b), see **limits** |\n";
      const documents = {
        sections: SECTION.repeat(Math.floor(250000 / SECTION.length)),
        table: "| Name | Type | Description |\n| --- | --- | --- |\n" + row.repeat(1000),
        list: "- an item of the list with some words\n".repeat(5000),
        nested: "- an item\n  - a nested one\n  - another one\n".repeat(1000),
        numbers: Array.from({ length: 5000 }, (_, i) => `${i + 1}. an item of the list\n`).join(""),
        changelog: "* a fix ([#123](https://github.com/a/b/issues/123))\n".repeat(5000),
        chinese: "这是一个用中文写的段落，包含**重点**和[链接](https://webda.io)。它有几句话。\n\n".repeat(4000),
        emphasis: "*a* **b** _c_ ".repeat(10000),
        code: "```json\n" + '{ "a_b": ["c", 1], "d": "*" },\n'.repeat(1000) + "```\n"
      };
      for (const [name, text] of Object.entries(documents)) {
        const { depth, work, memory } = measureMarkdown(text, MAX_MARKDOWN_DEPTH);
        assert.ok(depth < 10, `${name}: ${depth}`);
        assert.ok(work < MAX_MARKDOWN_WORK, `${name}: ${work}`);
        assert.ok(memory < MAX_MARKDOWN_MEMORY, `${name}: ${memory}`);
      }
      const document = fill(SECTION, 100000);
      assert.strictEqual(await sanitizeMarkdown(document), document);
    });
  }

  @test
  async oneParameterRaisesTheLimits() {
    const parse = (value: string) => value.length;
    const long = "a".repeat(DEFAULT_MAX_MARKDOWN_LENGTH);
    assert.strictEqual(new MarkdownBudget().parse(long, parse), long.length);
    await assert.rejects(
      () => sanitizeInput({ notes: long + "a" }, { modes: { notes: "markdown" } }),
      refused(/^notes: Markdown is longer than 262144 characters$/)
    );
    const text = SECTION.repeat(Math.floor(900000 / SECTION.length));
    await this.request(async () => assert.strictEqual(new MarkdownBudget().parse(text, parse), text.length), {
      maxMarkdownLength: 1048576
    });
  }

  @test
  async aLowerLengthKeepsTheBudgetOfTheRequest() {
    const modes = { "*": "markdown" };
    const texts = (length: number) =>
      Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`t${i}`, "*a* b\n\n".repeat(200).slice(0, length)]));
    await this.request(
      async () => {
        const input = texts(900);
        assert.deepStrictEqual(await sanitizeInput(input, { modes }), input);
        await assert.rejects(
          () => sanitizeInput(texts(1001), { modes }),
          (err: any) => refused(/^t0: Markdown is longer than 1000 characters$/)(err) && !err.shared
        );
      },
      { maxMarkdownLength: 1000 }
    );
  }

  @test
  async anAbsurdLengthDoesNotBreakTheClock() {
    await this.requestWithClock(
      async () => assert.strictEqual(await sanitizeMarkdown("a ".repeat(1000)), "a ".repeat(1000)),
      {
        maxMarkdownLength: 1e15
      }
    );
  }

  @test
  async everyTextCosts() {
    await this.request(async () => {
      const modes = { "texts.*": "markdown" };
      // Nothing to parse
      for (const text of ["", "\ufeff"]) {
        const empty = { texts: Array(100000).fill(text) };
        assert.deepStrictEqual(await sanitizeInput(empty, { modes }), empty);
      }
      // Accepted if only their length and their lines counted
      await assert.rejects(
        () => sanitizeInput({ texts: Array(30000).fill("a") }, { modes }),
        (err: any) => refused(/too long to parse together$/)(err) && err.shared
      );
    });
  }

  @test
  async emphasisHidesNothing() {
    for (const [text, expected] of [
      ["*<b>*", "*&lt;b>*"],
      ["**[a](javascript:b)**", "**[a](#)**"],
      ["_<javascript:a>_", "_&lt;javascript:a>_"],
      ["*a **b* c** `*<b>*`", "*a **b* c** `*<b>*`"]
    ]) {
      assert.strictEqual(await sanitizeMarkdown(text), expected);
    }
  }

  @test
  async theRefusedAttributeIsNamed() {
    const long = ">".repeat(10000);
    const modes = { notes: "markdown", "items.*.body": "markdown" };
    await assert.rejects(() => sanitizeInput({ notes: long }, { modes }), refused(/^notes: Markdown nests/));
    await assert.rejects(
      () => sanitizeInput({ items: [{ body: "a" }, { body: long }] }, { modes }),
      (err: any) => refused(/^items\.1\.body: Markdown nests/)(err) && err.attribute === "items.1.body"
    );
    await assert.rejects(() => sanitizeString(long, "markdown", "notes"), refused(/^notes: Markdown nests/));
    await assert.rejects(() => sanitizeString(long, "markdown"), refused(/^Markdown nests/));
    // Another error is not changed
    const failure = new Error("transform");
    const transform = () => {
      throw failure;
    };
    await assert.rejects(() => sanitizeInput({ a: "<b>x</b>" }, { transformTags: { b: transform } }), failure);
    // The path is client data
    const key = "k".repeat(10000);
    await assert.rejects(
      () => sanitizeInput({ [key]: long }, { modes: { "*": "markdown" } }),
      (err: any) => err.message.length < 500
    );
  }

  @test
  async theTextsOfARequestShareTheWork() {
    await this.request(async () => {
      // Not parsed: only the work is counted
      const text = fill("a\n=\n", 4000);
      const { work } = measureMarkdown(text, MAX_MARKDOWN_DEPTH);
      assert.ok(work < MAX_MARKDOWN_WORK);
      const budget = new MarkdownBudget();
      assert.strictEqual(budget.spent, false);
      let parsed = 0;
      const parse = () => ++parsed;
      assert.throws(
        () => {
          for (;;) budget.parse(text, parse);
        },
        refused(/^The Markdown texts of the request are too long to parse together$/)
      );
      assert.strictEqual(parsed, Math.floor(MAX_MARKDOWN_WORK / work));
      assert.strictEqual(budget.spent, true);
      // A refused text spends nothing: the others are still parsed
      assert.strictEqual(budget.parse("a", parse), parsed);
    });
  }

  @test
  async theClockStopsTheParse() {
    const endless = () => {
      for (;;);
    };
    const long = "a".repeat(2000);
    const late = (attribute: string) => (err: any) => {
      // The server is slow, the text is not wrong: the request can be sent again
      assert.ok(err instanceof MarkdownTimeout, err);
      assert.strictEqual(err.getResponseCode(), 503);
      assert.strictEqual(err.getCode(), "BUSY");
      assert.strictEqual(err.message, `${attribute}The Markdown texts of the request take more than 2000 ms to parse`);
      return true;
    };
    await this.requestWithClock(async () => {
      const budget = new MarkdownBudget();
      assert.strictEqual(
        budget.parse(long, value => value.length),
        2000
      );
      // Do not wait for the whole time
      (budget as any).time = 50;
      assert.throws(() => budget.parse(long, endless), late(""));
      // No time is left for the next one, however short
      assert.throws(() => budget.parse("a", value => value), late(""));
      // An error of the parser is not hidden
      const failure = new Error("parser");
      const fail = () => {
        throw failure;
      };
      assert.throws(() => new MarkdownBudget().parse(long, fail), failure);
      assert.throws(() => new MarkdownBudget().parse("a", fail), failure);
    });
    // The attribute is named
    await this.requestWithClock(async () => {
      const context = {};
      (getMarkdownBudget(context) as any).time = 0;
      const modes = { "items.*.body": "markdown" };
      await assert.rejects(() => sanitizeInput({ items: [{ body: "a" }] }, { modes }, context), late("items.0.body: "));
      await assert.rejects(() => sanitizeString("a", "markdown", "notes", context), late("notes: "));
      await assert.rejects(() => sanitizeString("a", "markdown", undefined, context), late(""));
    });
  }

  @test
  async aRequestHasOneBudget() {
    const context = {};
    const budget = getMarkdownBudget(context);
    assert.strictEqual(getMarkdownBudget(context), budget);
    assert.notStrictEqual(getMarkdownBudget({}), budget);
    const operation = {};
    shareMarkdownBudget(operation, context);
    assert.strictEqual(getMarkdownBudget(operation), budget);
    renewMarkdownBudget(context);
    assert.notStrictEqual(getMarkdownBudget(context), budget);
    // The global context outlives the requests
    const system = { isGlobalContext: () => true };
    assert.notStrictEqual(getMarkdownBudget(system), getMarkdownBudget(system));

    // Whatever the function that sanitizes
    await this.request(async () => {
      let sanitized = 0;
      const text = fill("a\n=\n", 4000);
      await assert.rejects(
        async () => {
          for (; sanitized < 60; sanitized += 3) {
            await sanitizeMarkdown(text);
            await sanitizeString(text, "markdown", "notes");
            await sanitizeInput({ notes: text }, { modes: { notes: "markdown" } });
          }
        },
        refused(/too long to parse together$/)
      );
      assert.ok(sanitized > 0);
    });
  }
  @test
  async aStreamIsSlowedDownInsteadOfRefused() {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout"] });
    const advance = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      // The turns of the event loop are real
      for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    };
    try {
      const context = {};
      const pace = new MarkdownPace(context);
      const text = fill("a\n=\n", 8000);
      const message = () => getMarkdownBudget(context).parse(text, value => value);
      /**
       * Ask for the next message
       * @returns whether it came
       */
      const ask = () => {
        const asked = { came: false };
        pace.run(async () => (asked.came = true));
        return asked;
      };
      // Each message has the budget of a request: the first two spend what was earned, and more
      for (let i = 0; i < 2; i++) {
        await pace.run(async () => message());
        assert.ok(getMarkdownBudget(context).usage > 0.5);
        assert.throws(message, refused(/too long to parse together$/));
      }
      const third = ask();
      await advance(1);
      assert.strictEqual(third.came, false);
      await advance(MARKDOWN_STREAM_PERIOD);
      assert.strictEqual(third.came, true);
      assert.strictEqual(getMarkdownBudget(context).usage, 0);
      // What is earned without a message is one budget at most
      await advance(100 * MARKDOWN_STREAM_PERIOD);
      for (let i = 0; i < 2; i++) {
        message();
        const next = ask();
        await advance(0);
        assert.strictEqual(next.came, i === 0);
        await advance(i * MARKDOWN_STREAM_PERIOD);
        assert.strictEqual(next.came, true);
      }
    } finally {
      vi.useRealTimers();
    }
  }

  @test
  async theStreamsRunOneAtATime() {
    // Wait for a turn: what another test left does not count
    const spend = () => vi.advanceTimersByTime(11);
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const run = (order: string[], name: string) =>
        new MarkdownPace({}).run(async () => {
          order.push(name);
          spend();
        });
      await run([], "warm up");
      const order: string[] = [];
      const runs = ["a", "b", "c"].map(name => run(order, name));
      const turns = new Promise<void>(resolve => {
        const turn = () => {
          order.push("turn");
          if (order.length < 7) setImmediate(turn);
          else resolve();
        };
        setImmediate(turn);
      });
      await Promise.all([...runs, turns]);
      // Never two streams in one turn of the event loop
      assert.doesNotMatch(order.join(" "), /[abc] [abc]/);
      assert.strictEqual(order.filter(name => name !== "turn").join(""), "abc");
    } finally {
      vi.useRealTimers();
    }
  }

  @test
  async aClientThatIsGoneIsNotWaitedFor() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const context = { isCancelled: false };
      const queue = new AsyncQueue<unknown>();
      const text = fill("a\n=\n", 8000);
      const spend = (pace: MarkdownPace) =>
        pace.run(async () => getMarkdownBudget(context).parse(text, value => value));
      // Cut while a message waits: it is not sanitized
      const cut = new MarkdownPace(context, queue);
      await spend(cut);
      await spend(cut);
      const waiting = assert.rejects(spend(cut), OperationCancelledError);
      await new Promise(resolve => setImmediate(resolve));
      queue.fail(new OperationCancelledError());
      await waiting;
      await assert.rejects(spend(cut), OperationCancelledError);
      // Closed normally: its messages are received, unless they take long
      const closed = new MarkdownPace(context, new AsyncQueue());
      await spend(closed);
      await spend(closed);
      context.isCancelled = true;
      let received = 0;
      let ended: unknown;
      const reading = (async () => {
        for (;;) {
          await spend(closed);
          received++;
        }
      })().catch(err => (ended = err));
      for (let i = 0; i < 200 && !ended; i++) {
        await vi.advanceTimersByTimeAsync(100);
        await new Promise(resolve => setImmediate(resolve));
      }
      await reading;
      assert.ok(ended instanceof OperationCancelledError);
      assert.ok(received >= 1 && received <= 3, `${received} messages`);
    } finally {
      vi.useRealTimers();
    }
  }
}
