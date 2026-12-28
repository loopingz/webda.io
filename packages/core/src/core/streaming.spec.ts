import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import {
  AsyncQueue,
  queueFlow,
  callOperation,
  getOperationStreaming,
  registerOperation,
  useContext
} from "../index.js";
import { WebdaApplicationTest } from "../test/index.js";
import { withoutMarkdownClock } from "../test/markdown.js";
import { TestApplication } from "../test/objects.js";
import { OperationContext } from "../contexts/operationcontext.js";
import * as WebdaError from "../errors/errors.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { useApplication } from "../application/hooks.js";
import { registerSchema } from "../schemas/hooks.js";
import { getMarkdownBudget } from "../contexts/markdownbudget.js";
import { ValidationBudget } from "../schemas/validationbudget.js";
import { useInstanceStorage } from "./instancestorage.js";
import {
  registerOperationAuthorizer,
  resolveArguments,
  unregisterOperationAuthorizer,
  type OperationAuthorizer
} from "./operations.js";
import { useCoreEvents } from "../events/events.js";
import { Session } from "../session/session.js";
import { InsufficientScope, scopeAuthorizer } from "../services/scopeauthorizer.js";

const state = { relayClosed: false };

/** Collects streamed chunks; can simulate a full client or a gone one. */
class StreamCtx extends OperationContext {
  chunks: unknown[] = [];
  full = false;
  gone = false;
  drains = 0;

  write(output: any, encoding?: any, cb?: any): boolean {
    if (!this.getExtension("operationStreaming")) return super.write(output, encoding, cb);
    if (this.gone) throw new WebdaError.OperationCancelledError();
    this.chunks.push(output);
    return !this.full;
  }

  async drained(): Promise<void> {
    this.drains++;
  }
}

class StreamService extends Service {
  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  static filterParameters(params: any) {
    return params;
  }

  async *relay(frames: AsyncIterable<{ text: string }>): AsyncGenerator<{ text: string; marker: unknown }> {
    try {
      for await (const frame of frames) {
        yield { text: frame.text.toUpperCase(), marker: useContext().getExtension("marker") };
      }
    } finally {
      state.relayClosed = true;
    }
  }

  async sum(values: AsyncIterable<{ value: number }>): Promise<{ total: number }> {
    let total = 0;
    for await (const v of values) total += v.value;
    return { total };
  }

  async *count(): AsyncGenerator<{ n: number }> {
    for (let n = 1; n <= 3; n++) yield { n };
  }

  plain(): string {
    return "plain";
  }
}

const schema = (name: string, value: any) => {
  useApplication().getSchemas()[name] = value;
  try {
    registerSchema(name, value);
  } catch {
    // registered by a previous test
  }
};

@suite
class StreamingOperationTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return { services: { Stream: { type: "StreamService" } } };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/StreamService", StreamService);
  }

  register() {
    const text = {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      "x-webda-stream": true
    };
    schema("Stream.Text", text);
    schema("Stream.TextOut", { ...text, required: [] });
    schema("Stream.Value", {
      type: "object",
      properties: { value: { type: "number" } },
      required: ["value"],
      "x-webda-stream": true
    });
    const op = (id: string, method: string, extra: any = {}) =>
      registerOperation(id, { service: "Stream", method, input: "void", output: "void", ...extra });
    op("Stream.Relay", "relay", { input: "Stream.Text", output: "Stream.TextOut" });
    op("Stream.Sum", "sum", { input: "Stream.Value" });
    op("Stream.Count", "count", { generator: true });
    op("Stream.Plain", "plain");
    op("Stream.Forced", "plain", { grpc: { streaming: "server" } });
  }

  async context(frames?: unknown[]): Promise<StreamCtx> {
    const ctx = new StreamCtx();
    await ctx.init();
    if (frames) {
      const queue = new AsyncQueue<unknown>();
      frames.forEach(f => queue.push(f));
      queue.end();
      ctx.setExtension("operationInputStream", queue);
    }
    return ctx;
  }

  @test
  async aFailedQueueGivesItsItemsThenItsError() {
    const queue = new AsyncQueue<string>({ size: item => item.length });
    const waiting = queue.next();
    queue.push("a");
    queue.push("b");
    queue.fail(new Error("cut"));
    queue.push("dropped");
    assert.strictEqual((await waiting).value, "a");
    assert.strictEqual((await queue.next()).value, "b");
    await assert.rejects(() => queue.next(), /cut/);
    await assert.rejects(() => queue.next(), /cut/);
    const discarded = new AsyncQueue<string>();
    discarded.push("a");
    discarded.fail(new Error("cut"), true);
    await assert.rejects(() => discarded.next(), /cut/);
    // An input that is over stays complete
    const ended = new AsyncQueue<string>();
    ended.end();
    ended.fail(new Error("cut"));
    assert.strictEqual((await ended.next()).done, true);
  }

  @test
  async anEndedQueueThatIsCutIsNotComplete() {
    const queue = new AsyncQueue<string>();
    queue.push("a");
    queue.end();
    queue.fail(new Error("cut"));
    assert.strictEqual((await queue.next()).value, "a");
    await assert.rejects(() => queue.next(), /cut/);
    await assert.rejects(() => queue.sleep(1000), /cut/);
    // The last item is not consumed while it is held
    const last = new AsyncQueue<string>();
    last.end();
    last.hold();
    const waiting = assert.rejects(last.sleep(60000), /cut/);
    last.fail(new Error("cut"));
    await waiting;
  }

  @test
  async aHeldQueueStopsItsProducer() {
    const calls: string[] = [];
    const queue = new AsyncQueue<number>({
      flow: queueFlow(
        20,
        1000,
        () => calls.push("pause"),
        () => calls.push("resume")
      )
    });
    // Not held: the operation is the slow one
    [1, 2, 3].forEach(item => queue.push(item, 1));
    assert.deepStrictEqual([calls, queue.paused], [[], false]);
    queue.hold();
    assert.deepStrictEqual([calls, queue.paused], [["pause"], true]);
    queue.push(4, 1);
    queue.release();
    for (let i = 0; i < 3; i++) await queue.next();
    assert.deepStrictEqual(calls, ["pause"]);
    await queue.next();
    assert.deepStrictEqual([calls, queue.paused], [["pause", "resume"], false]);
    // On the bytes too, while it is held; what is dropped lets the producer go on
    queue.hold();
    queue.push(5, 101);
    assert.strictEqual(queue.paused, true);
    queue.fail(new Error("cut"), true);
    assert.deepStrictEqual([calls.length, queue.paused], [4, false]);
  }

  @test
  async theMessagesOfAStreamArePaced() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const note = { type: "object", properties: { text: { type: "string", "x-webda-sanitize": "markdown" } } };
      useApplication().getSchemas()["Stream.Markdown"] = note as any;
      registerSchema("Stream.Markdown", note);
      const ctx = new StreamCtx();
      const queue = new AsyncQueue<unknown>();
      // Each takes more than half of what a stream can spend at once. A message without a text does not wait
      const slow = { text: "a\n=\n".repeat(2000) };
      [slow, slow, { count: 1 }, { text: "" }, slow].forEach(item => queue.push(item));
      ctx.setExtension("operationInputStream", queue);
      const definition: any = { id: "Stream.Markdown", input: "Stream.Markdown", streaming: "client" };
      const [input] = await resolveArguments(ctx, definition);
      await withoutMarkdownClock(async () => {
        for (let i = 0; i < 4; i++) await input.next();
      });
      let received = false;
      const last = input.next().then(() => (received = true));
      for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
      assert.strictEqual(received, false);
      await withoutMarkdownClock(async () => {
        await vi.advanceTimersByTimeAsync(5000);
        await last;
      });
    } finally {
      vi.useRealTimers();
    }
  }

  @test
  async aCutInputNotAwaitedYetIsNoUnhandledRejection() {
    const ctx = new StreamCtx();
    const queue = new AsyncQueue<unknown>();
    ctx.setExtension("operationInputStream", queue);
    const [input] = await resolveArguments(ctx, { id: "Stream.Any", input: "void", streaming: "client" } as any);
    const unhandled: unknown[] = [];
    const listener = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", listener);
    try {
      const message = input.next();
      queue.fail(new Error("cut"));
      await new Promise(resolve => setTimeout(resolve, 20));
      await assert.rejects(() => message, /cut/);
    } finally {
      process.off("unhandledRejection", listener);
    }
    assert.deepStrictEqual(unhandled, []);
  }

  @test
  async asyncQueueTracksPendingBytes() {
    const plain = new AsyncQueue<string>();
    plain.push("abc");
    assert.strictEqual(plain.pendingBytes, 0);
    const queue = new AsyncQueue<string>({ size: item => item.length });
    queue.push("abc");
    queue.push("de");
    queue.push("raw", 100);
    assert.strictEqual(queue.pendingBytes, 105);
    await queue.next();
    assert.strictEqual(queue.pendingBytes, 102);
    queue.end(true);
    assert.strictEqual(queue.pendingBytes, 0);
    assert.strictEqual(queue.pending, 0);
    const consumed = new AsyncQueue<string>({ size: item => item.length });
    consumed.push("abcd");
    await consumed.next();
    consumed.push("x");
    assert.strictEqual(consumed.pendingBytes, 1);
  }

  @test
  async derivesTheStreamingMode() {
    this.register();
    const ops = useInstanceStorage().operations;
    assert.strictEqual(getOperationStreaming(ops["Stream.Relay"]), "bidi");
    assert.strictEqual(getOperationStreaming(ops["Stream.Sum"]), "client");
    assert.strictEqual(getOperationStreaming(ops["Stream.Count"]), "server");
    assert.strictEqual(getOperationStreaming(ops["Stream.Plain"]), "none");
    assert.strictEqual(getOperationStreaming(ops["Stream.Forced"]), "server");
  }

  @test
  async runsABidirectionalOperationInsideItsContext() {
    this.register();
    const ctx = await this.context([{ text: "a" }, { text: "b" }]);
    ctx.setExtension("marker", "m1");
    await callOperation(ctx, "Stream.Relay");
    // useContext() after a yield still sees the operation context
    assert.deepStrictEqual(ctx.chunks, [
      { text: "A", marker: "m1" },
      { text: "B", marker: "m1" }
    ]);
  }

  @test
  async runsAClientStreamingOperation() {
    this.register();
    const ctx = await this.context([{ value: 2 }, { value: 3 }]);
    await callOperation(ctx, "Stream.Sum");
    assert.deepStrictEqual(JSON.parse(ctx.getOutput()), { total: 5 });
  }

  @test
  async rejectsAnInvalidStreamedMessage() {
    this.register();
    const ctx = await this.context([{ value: 1 }, { value: "two" }]);
    await assert.rejects(
      () => callOperation(ctx, "Stream.Sum"),
      (err: any) => {
        assert.ok(err instanceof WebdaError.BadRequest);
        assert.match(err.message, /InvalidInput/);
        return true;
      }
    );
  }

  @test
  async eachMessageHasItsOwnValidationBudget() {
    this.register();
    const list = { type: "array", items: { type: "number" } };
    schema("Stream.Long", { type: "object", properties: { value: { type: "number" }, list }, "x-webda-stream": true });
    registerOperation("Stream.SumLong", { service: "Stream", method: "sum", input: "Stream.Long", output: "void" });
    // Without a text, but too long to validate without a clock
    const long = Array(5000).fill(1);
    const ctx = await this.context([2, 3, 4].map(value => ({ value, list: long })));
    const seen: { budget: ValidationBudget; usage: number }[] = [];
    const { validate } = ValidationBudget.prototype;
    ValidationBudget.prototype.validate = function record(this: ValidationBudget, compiled, value) {
      seen.push({ budget: this, usage: this.usage });
      try {
        return validate.call(this, compiled, value);
      } finally {
        // The stream is slowed down by what the validation of its messages takes
        assert.ok(getMarkdownBudget(ctx).usage > 0);
      }
    };
    try {
      await callOperation(ctx, "Stream.SumLong");
    } finally {
      ValidationBudget.prototype.validate = validate;
    }
    assert.deepStrictEqual(
      seen.map(({ usage }) => usage),
      [0, 0, 0]
    );
    assert.strictEqual(new Set(seen.map(({ budget }) => budget)).size, 3);
  }

  @test
  async requiresAnInputStream() {
    this.register();
    const ctx = await this.context();
    await assert.rejects(() => callOperation(ctx, "Stream.Sum"), /expects a stream/);
  }

  @test
  async authorizersGateAStreamedInput() {
    this.register();
    const calls: any[] = [];
    const before: string[] = [];
    let answer: () => true | string = () => "no";
    const authorizer: OperationAuthorizer = async (_ctx, operationId, _operation, options) => {
      calls.push({ operationId, ...options });
      return answer();
    };
    const off = useCoreEvents("Webda.BeforeOperation", evt => {
      before.push(evt.operationId);
    });
    registerOperationAuthorizer(authorizer);
    try {
      for (const id of ["Stream.Sum", "Stream.Relay"]) {
        const frames = [{ value: 2, text: "a" }];
        const refused = await this.context(frames);
        // The input of a previous operation on the same context is not the one of this operation
        refused.setExtension("operationResolvedInput", { value: 1 });
        await assert.rejects(() => callOperation(refused, id), WebdaError.Forbidden);
        assert.deepStrictEqual(calls.splice(0), [{ operationId: id, input: undefined, probe: false }]);
        assert.deepStrictEqual(refused.chunks, []);
        assert.deepStrictEqual(before, [], "the operation did not start");
      }
      // An authorizer that needs the input refuses
      answer = () => {
        throw new TypeError("no input");
      };
      await assert.rejects(async () => callOperation(await this.context([]), "Stream.Sum"), WebdaError.Forbidden);
      answer = () => true;
      const allowed = await this.context([{ value: 2 }, { value: 3 }]);
      await callOperation(allowed, "Stream.Sum");
      assert.deepStrictEqual(JSON.parse(allowed.getOutput()), { total: 5 });
      assert.deepStrictEqual(before, ["Stream.Sum"]);
    } finally {
      unregisterOperationAuthorizer(authorizer);
      off();
    }
  }

  @test
  async tokenScopesCoverAStreamedInput() {
    this.register();
    registerOperationAuthorizer(scopeAuthorizer);
    try {
      const ctx = await this.context([{ value: 2 }]);
      ctx.setSession(Object.assign(new Session(), { scopes: ["Stream.Plain"] }));
      await assert.rejects(() => callOperation(ctx, "Stream.Sum"), InsufficientScope);
      const covered = await this.context([{ value: 2 }]);
      covered.setSession(Object.assign(new Session(), { scopes: ["Stream.Sum"] }));
      await callOperation(covered, "Stream.Sum");
      assert.deepStrictEqual(JSON.parse(covered.getOutput()), { total: 2 });
    } finally {
      unregisterOperationAuthorizer(scopeAuthorizer);
    }
  }

  @test
  async waitsWhenTheClientIsFull() {
    this.register();
    const ctx = await this.context();
    ctx.full = true;
    await callOperation(ctx, "Stream.Count");
    assert.strictEqual(ctx.chunks.length, 3);
    assert.strictEqual(ctx.drains, 3);
  }

  @test
  async cancellationEndsTheGenerator() {
    this.register();
    state.relayClosed = false;
    const queue = new AsyncQueue<unknown>();
    queue.push({ text: "a" });
    const ctx = await this.context();
    ctx.setExtension("operationInputStream", queue);
    ctx.gone = true;
    await assert.rejects(() => callOperation(ctx, "Stream.Relay"), WebdaError.OperationCancelledError);
    assert.strictEqual(state.relayClosed, true);
  }
}
