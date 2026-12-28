import { suite, test } from "@webda/test";
import * as assert from "assert";
import { EventEmitter, on } from "node:events";
import {
  InputTimeout,
  MarkdownTimeout,
  ModelNotFoundError,
  registerOperation,
  Session,
  useContext,
  useService,
  WebdaError
} from "@webda/core";
import { McpFixtureTest, registerFixture, fixtureTrace } from "../test/fixture.js";
import {
  CancelledError,
  errorToToolResult,
  McpOperationContext,
  runOperation,
  toToolResult,
  truncateUtf8
} from "./invoke.js";
import { operationToTool } from "./tools.js";

const echoEntry = () =>
  operationToTool(
    "Fixture.Echo",
    { id: "Fixture.Echo", input: "void", output: "Fixture.Echo.output", method: "echo" },
    () => ({
      type: "object",
      properties: { text: { type: "string" } }
    })
  );
const plainEntry = (id: string) =>
  operationToTool(id, { id, input: "void", output: "void", method: "m" }, () => undefined);

@suite
class InvokeTest extends McpFixtureTest {
  @test
  async runsServiceOperationWithArguments() {
    registerFixture();
    const { value, streamed } = await runOperation("Fixture.Echo", { session: new Session(), input: { text: "hi" } });
    assert.deepStrictEqual(value, { text: "hi" });
    assert.strictEqual(streamed, false);
  }

  @test
  async returnsScalarsAndVoid() {
    registerFixture();
    assert.deepStrictEqual(await runOperation("Fixture.Version", { session: new Session() }), {
      value: "1.2.3",
      streamed: false
    });
    assert.deepStrictEqual(await runOperation("Fixture.Noop", { session: new Session() }), {
      value: undefined,
      streamed: false
    });
  }

  @test
  async collectsStreamedChunksAndReportsThem() {
    registerFixture();
    const seen: Array<[unknown, number]> = [];
    const { value, streamed } = await runOperation("Fixture.Count", {
      session: new Session(),
      input: { n: 3 },
      onChunk: (chunk, index) => seen.push([chunk, index])
    });
    assert.strictEqual(streamed, true);
    assert.deepStrictEqual(value, [
      { index: 1, total: 3 },
      { index: 2, total: 3 },
      { index: 3, total: 3 }
    ]);
    assert.deepStrictEqual(
      seen.map(s => s[1]),
      [1, 2, 3]
    );
  }

  @test
  async privateFieldsNeverLeave() {
    registerFixture();
    const expected = { a: 1, n: { ok: 2 } };
    const plain = await runOperation("Fixture.Private", { session: new Session() });
    assert.deepStrictEqual(plain.value, expected);
    const seen: unknown[] = [];
    const streamed = await runOperation("Fixture.PrivateStream", {
      session: new Session(),
      onChunk: chunk => seen.push(chunk)
    });
    assert.deepStrictEqual(streamed.value, [expected]);
    assert.deepStrictEqual(seen, [expected]);
  }

  @test
  async streamedUndefinedChunksAreKept() {
    registerFixture();
    (useService("Fixture" as any) as any).sparse = async function* sparse() {
      yield undefined;
      yield { x: "s", toDTO: () => ({ a: 1 }) };
    };
    registerOperation("Fixture.Sparse", { service: "Fixture", method: "sparse", input: "void", output: "void" });
    const seen: unknown[] = [];
    const streamed = await runOperation("Fixture.Sparse", {
      session: new Session(),
      onChunk: chunk => seen.push(chunk)
    });
    assert.deepStrictEqual(streamed.value, [undefined, { a: 1 }]);
    assert.deepStrictEqual(seen, [undefined, { a: 1 }]);
  }

  @test
  async cancellationStopsTheGenerator() {
    registerFixture();
    const controller = new AbortController();
    await assert.rejects(
      runOperation("Fixture.Count", {
        session: new Session(),
        input: { n: 100 },
        signal: controller.signal,
        onChunk: (_chunk, index) => index === 2 && controller.abort()
      }),
      CancelledError
    );
  }

  @test
  async anOperationListeningToTheSignalIsCancelled() {
    registerFixture();
    (useService("Fixture" as any) as any).listen = async function* listen() {
      const { signal } = useContext<McpOperationContext>();
      yield 1;
      for await (const [event] of on(new EventEmitter(), "never", { signal })) yield event;
    };
    registerOperation("Fixture.Listen", { service: "Fixture", method: "listen", input: "void", output: "void" });
    const controller = new AbortController();
    const call = runOperation("Fixture.Listen", {
      session: new Session(),
      signal: controller.signal,
      onChunk: () => setImmediate(() => controller.abort())
    });
    await assert.rejects(call, CancelledError);
  }

  @test
  async theEndOfTheSessionAbortsTheCall() {
    const ctx = new McpOperationContext();
    ctx.setExtension("operationStreaming", true);
    ctx.write({ a: 1 });
    const ended = new Error("Session ended");
    ctx.endSession(ended);
    assert.strictEqual(ctx.signal.aborted, true);
    assert.deepStrictEqual(ctx.chunks, []);
    assert.throws(() => ctx.write({ a: 2 }), ended);
  }

  @test
  async chunksAreDroppedOnceNobodyWaits() {
    const ctx = new McpOperationContext();
    const controller = new AbortController();
    ctx.abortWith(controller.signal);
    ctx.setExtension("operationStreaming", true);
    ctx.write({ a: 1 });
    assert.strictEqual(ctx.chunks.length, 1);
    // The operation is still waiting for something else
    controller.abort();
    assert.deepStrictEqual(ctx.chunks, []);
  }

  @test
  async aStreamThatFitsExactlyIsComplete() {
    registerFixture();
    const options = { session: new Session(), input: { n: 3 } };
    const { value } = await runOperation("Fixture.Count", options);
    const size = Buffer.byteLength(JSON.stringify({ items: value }));
    const whole = await runOperation("Fixture.Count", { ...options, maxOutputBytes: size });
    assert.deepStrictEqual(whole, { value, streamed: true });
    const cut = await runOperation("Fixture.Count", { ...options, maxOutputBytes: size - 1 });
    assert.strictEqual(cut.stopped, true);
  }

  @test
  async anUndefinedChunkCountsAsTheNullItIsSentAs() {
    registerFixture();
    (useService("Fixture" as any) as any).holes = async function* holes() {
      for (let i = 0; i < 100; i++) yield undefined;
    };
    registerOperation("Fixture.Holes", { service: "Fixture", method: "holes", input: "void", output: "void" });
    const { value } = await runOperation("Fixture.Holes", { session: new Session(), maxOutputBytes: 31 });
    // {"items":[null,null,null,null]} is 31 bytes long
    assert.strictEqual((value as unknown[]).length, 5);
  }

  @test
  async aCallIsOverOnceItsOperationIs() {
    registerFixture();
    fixtureTrace.reset();
    await runOperation("Fixture.Endless", {
      session: new Session(),
      maxOutputBytes: 1024,
      onStart: () => {
        fixtureTrace.steps.push("start");
        return () => fixtureTrace.steps.push("over");
      }
    });
    assert.deepStrictEqual(fixtureTrace.steps, ["start", "closed", "over"]);
  }

  @test
  async enforcesPermission() {
    registerFixture();
    await assert.rejects(runOperation("Fixture.Secret", { session: new Session() }), /PermissionDenied/);
    const alice = new Session();
    alice.login("alice", "alice");
    assert.deepStrictEqual((await runOperation("Fixture.Secret", { session: alice })).value, { secret: 42 });
  }

  @test
  async validatesInput() {
    registerFixture();
    await assert.rejects(runOperation("Fixture.Echo", { session: new Session(), input: {} }), /InvalidInput/);
  }

  @test
  toolResultForObject() {
    const result = toToolResult(echoEntry(), { text: "hi" }, false, 1024);
    assert.deepStrictEqual(result, {
      content: [{ type: "text", text: '{"text":"hi"}' }],
      structuredContent: { text: "hi" }
    });
  }

  @test
  toolResultWrapsScalarsAndStreams() {
    assert.deepStrictEqual(toToolResult(plainEntry("Fixture.Version"), "1.2.3", false, 1024), {
      content: [{ type: "text", text: '{"value":"1.2.3"}' }],
      structuredContent: { value: "1.2.3" }
    });
    assert.deepStrictEqual(toToolResult(plainEntry("Fixture.Count"), [1, 2], true, 1024), {
      content: [{ type: "text", text: '{"items":[1,2]}' }],
      structuredContent: { items: [1, 2] }
    });
  }

  @test
  voidOutputHasNoStructuredContent() {
    const result = toToolResult(echoEntry(), undefined, false, 1024);
    assert.deepStrictEqual(result, { content: [{ type: "text", text: "" }] });
  }

  @test
  nonWebdaErrorsWithoutCodeAreReadable() {
    // Duck-typed getResponseCode without getCode must not throw inside the handler
    const foreign = Object.assign(new Error("foreign"), { getResponseCode: () => 400 });
    assert.deepStrictEqual(errorToToolResult(foreign), {
      isError: true,
      content: [{ type: "text", text: "BAD_REQUEST: foreign" }]
    });
  }

  @test
  truncateUtf8KeepsCharacterBoundaries() {
    assert.deepStrictEqual(truncateUtf8("abc", 3), { text: "abc", truncated: false, bytes: 3 });
    assert.deepStrictEqual(truncateUtf8("abcd", 3), { text: "abc", truncated: true, bytes: 4 });
    // "é" is two bytes: a 3-byte cut keeps one character, not one and a half
    assert.deepStrictEqual(truncateUtf8("\u00e9\u00e9", 3), { text: "\u00e9", truncated: true, bytes: 4 });
    // "€" is three bytes
    assert.deepStrictEqual(truncateUtf8("\u20ac\u20ac", 5), { text: "\u20ac", truncated: true, bytes: 6 });
    assert.deepStrictEqual(truncateUtf8("\u20ac", 2), { text: "", truncated: true, bytes: 3 });
  }

  @test
  toolResultTruncatesLargeOutput() {
    const result = toToolResult(echoEntry(), { text: "x".repeat(100) }, false, 32);
    assert.strictEqual(result.isError, true);
    assert.strictEqual(result.structuredContent, undefined);
    const text = (result.content[0] as any).text as string;
    assert.ok(text.startsWith('{"text":"xxxxxxxxxxxxxxxxxxxxxx'));
    assert.ok(text.includes("[output truncated:"));
  }

  @test
  errorsBecomeToolResults() {
    assert.deepStrictEqual(errorToToolResult(new WebdaError.BadRequest("nope")), {
      isError: true,
      content: [{ type: "text", text: "BAD_REQUEST: nope" }]
    });
    assert.deepStrictEqual(errorToToolResult(new ModelNotFoundError("k1")), {
      isError: true,
      content: [{ type: "text", text: "NOT_FOUND: Not found: k1" }]
    });
    assert.deepStrictEqual(errorToToolResult(new Error("secret db password")), {
      isError: true,
      content: [{ type: "text", text: "Internal error" }]
    });
    // The client can try again
    assert.deepStrictEqual(errorToToolResult(new MarkdownTimeout("too slow", "body")), {
      isError: true,
      content: [{ type: "text", text: "BUSY: body: too slow" }]
    });
    // The errors of the queries and of the stores
    const refused = (more: object) => Object.assign(new Error("use a narrower filter"), more);
    for (const [error, text] of [
      [refused({ getResponseCode: () => 400 }), "BAD_REQUEST: use a narrower filter"],
      [refused({ getResponseCode: () => 400, code: "SCAN_LIMIT" }), "SCAN_LIMIT: use a narrower filter"],
      [refused({ getResponseCode: () => 500 }), "Internal error"],
      [refused({ code: "ECONNREFUSED" }), "Internal error"],
      [undefined, "Internal error"]
    ]) {
      assert.deepStrictEqual(errorToToolResult(error), { isError: true, content: [{ type: "text", text }] });
    }
    // Server errors are masked, even when they carry a code
    assert.deepStrictEqual(errorToToolResult(new WebdaError.ServiceUnavailable("db-1 is down")), {
      isError: true,
      content: [{ type: "text", text: "Internal error" }]
    });
    assert.deepStrictEqual(errorToToolResult(new WebdaError.SessionUnverified()), {
      isError: true,
      content: [{ type: "text", text: "SESSION_UNVERIFIED: Session cannot be verified" }]
    });
    assert.deepStrictEqual(errorToToolResult(new InputTimeout("too long to validate")), {
      isError: true,
      content: [{ type: "text", text: "BUSY: too long to validate" }]
    });
    assert.deepStrictEqual(errorToToolResult(new CancelledError()), {
      isError: true,
      content: [{ type: "text", text: "Cancelled" }]
    });
  }

  @test
  async alreadyAbortedSignalIsCancelled() {
    registerFixture();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      runOperation("Fixture.Echo", { session: new Session(), input: { text: "hi" }, signal: controller.signal }),
      CancelledError
    );
  }

  @test
  toolResultTruncationKeepsUtf8Valid() {
    // {"text":"é...: the cut at an odd byte count falls inside a two-byte character
    const result = toToolResult(echoEntry(), { text: "é".repeat(50) }, false, 10);
    const text = (result.content[0] as any).text as string;
    assert.ok(!text.includes("\uFFFD"));
    assert.ok(text.includes("[output truncated:"));
  }

  @test
  async logsWarningWhenProgressChunkHandlerThrows() {
    registerFixture();
    const res = await runOperation("Fixture.Count", {
      session: new Session(),
      input: { n: 2 },
      onChunk: () => {
        throw new Error("progress notification failed");
      }
    });
    assert.strictEqual(res.streamed, true);
    assert.strictEqual((res.value as unknown[]).length, 2);
  }
}
