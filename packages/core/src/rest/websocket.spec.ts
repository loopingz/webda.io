import { suite, test } from "@webda/test";
import * as assert from "assert";
import { EventEmitter } from "node:events";
import { connect } from "node:net";
import WebSocket from "ws";
import {
  type OperationAuthorizer,
  registerOperation,
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  useContext,
  useCore,
  useCoreEvents,
  useParameters,
  useService
} from "../index.js";
import type { WebContext } from "../contexts/webcontext.js";
import { WebSocketOperationContext } from "../contexts/websocketcontext.js";
import { HttpContext } from "../contexts/httpcontext.js";
import { WebdaApplicationTest } from "../test/index.js";
import { TestApplication } from "../test/objects.js";
import { HttpServer } from "../services/httpserver.service.js";
import * as WebdaError from "../errors/errors.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { useApplication } from "../application/hooks.js";
import { registerSchema } from "../schemas/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import {
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  type OperationAuthorizer
} from "../core/operations.js";
import { useRouter } from "./hooks.js";
import { Session } from "../session/session.js";
import { truncateUtf8 } from "./restoperationstransport.service.js";

const state = {
  closed: false,
  started: 0,
  gate: Promise.resolve() as Promise<void>,
  reply: undefined as any,
  replyError: undefined as Error | undefined,
  end: undefined as string | undefined,
  notes: [] as any[]
};

/** A socket driven by the test instead of a client */
class FakeSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];
  failSend = false;
  closed?: { code: number; reason?: string };

  send(text: string, cb?: (err?: Error) => void) {
    this.sent.push(text);
    cb?.(this.failSend ? new Error("send failed") : undefined);
  }

  close(code: number, reason?: string) {
    if (this.closed) return;
    this.closed = { code, reason };
    this.readyState = 3;
    this.emit("close");
  }
}

class WsFixtureService extends Service {
  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  static filterParameters(params: any) {
    return params;
  }

  async *connect(frames: AsyncIterable<{ frame: string }>) {
    const auth = () => useContext<WebContext>().getHttpContext()?.getUniqueHeader("authorization") ?? "none";
    try {
      state.started++;
      yield { frame: `hello ${auth()}` };
      for await (const f of frames) {
        if (f.frame === "fail") throw new WebdaError.NotFound("No such frame");
        if (f.frame === "boom") throw new Error("secret database password");
        if (f.frame === "longfail") throw new WebdaError.BadRequest("é".repeat(100) + " is not accepted");
        if (f.frame === "who") {
          yield { frame: `user ${useContext<WebContext>().getSession<any>()?.userId}` };
          continue;
        }
        if (f.frame === "cancel") throw new WebdaError.OperationCancelledError();
        if (f.frame === "bye") return;
        yield { frame: `echo ${f.frame}` };
      }
      state.end = "complete";
    } catch (err) {
      state.end = (err as Error).name;
      throw err;
    } finally {
      state.closed = true;
    }
  }

  /** A plain (not streamed) answer, or the error to raise */
  reply() {
    if (state.replyError) throw state.replyError;
    return state.reply;
  }

  /** Keeps a note, as it receives it */
  save(note: unknown) {
    state.notes.push(note);
    return { saved: true };
  }

  /** Keeps streamed notes, as it receives them */
  async *saveEach(notes: AsyncIterable<unknown>) {
    for await (const note of notes) {
      state.notes.push(note);
      yield { frame: "saved" };
    }
  }

  /** Never reads its input: waits on the gate, then writes (which throws once cancelled) */
  async *stall(_frames: AsyncIterable<{ frame: string }>) {
    try {
      yield { frame: "stalled" };
      await state.gate;
      yield { frame: "late" };
    } finally {
      state.closed = true;
    }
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

/**
 * Collects the messages and the close code of a socket
 * @param ws - the socket
 * @returns the messages and a promise of the close code
 */
function watch(ws: WebSocket) {
  const messages: any[] = [];
  ws.on("message", data => messages.push(JSON.parse(String(data))));
  const reasons: string[] = [];
  const closed = new Promise<number>(resolve =>
    ws.on("close", (code, reason) => {
      reasons.push(String(reason));
      resolve(code);
    })
  );
  return { messages, closed, reasons };
}

/**
 * @param check - condition
 */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i++) await new Promise(r => setTimeout(r, 10));
  if (!check()) throw new Error("timed out");
}

@suite
class WebSocketOperationTest extends WebdaApplicationTest {
  port: number;

  getTestConfiguration(): any {
    return {
      services: {
        Ws: { type: "Webda/WsFixtureService" },
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        RESTService: {
          type: "Webda/RESTOperationsTransport",
          webSocketMaxPayload: 2048,
          webSocketMaxQueuedMessages: 50,
          webSocketMaxQueuedBytes: 20000
        }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/WsFixtureService", WsFixtureService);
    app.addModda("Webda/HttpServer", HttpServer);
  }

  /** Registers the fixture operations, exposes them over REST and starts the server once. */
  async url(): Promise<string> {
    if (!this.port) {
      const frame = {
        type: "object",
        properties: { frame: { type: "string" } },
        required: ["frame"],
        "x-webda-stream": true
      };
      schema("Ws.Frame", frame);
      registerOperation("Ws.Connect", { service: "Ws", method: "connect", input: "Ws.Frame", output: "Ws.Frame" });
      registerOperation("Ws.Guarded", {
        service: "Ws",
        method: "connect",
        input: "Ws.Frame",
        output: "Ws.Frame",
        permission: "userId = 'alice'"
      });
      registerOperation("Ws.Flagged", {
        service: "Ws",
        method: "connect",
        input: "Ws.Frame",
        output: "Ws.Frame",
        featureFlag: "ws-disabled-flag"
      });
      registerOperation("Ws.Stall", { service: "Ws", method: "stall", input: "Ws.Frame", output: "Ws.Frame" });
      const note = {
        type: "object",
        properties: {
          title: { type: "string" },
          body: { type: "string", "x-webda-sanitize": "html" },
          source: { type: "string", "x-webda-sanitize": "markdown" },
          raw: { type: "string", "x-webda-sanitize": "none" },
          tags: { type: "array", items: { type: "string" } }
        },
        required: ["title"],
        additionalProperties: false
      };
      schema("Ws.Save.input", { type: "object", properties: { note }, required: ["note"] });
      schema("Ws.Note", { ...note, "x-webda-stream": true });
      registerOperation("Ws.Save", { service: "Ws", method: "save", input: "Ws.Save.input", output: "void" });
      registerOperation("Ws.SaveEach", { service: "Ws", method: "saveEach", input: "Ws.Note", output: "Ws.Frame" });
      const ops = useInstanceStorage().operations;
      (useService("RESTService" as any) as any).exposeServiceOperations({
        "Ws.Save": ops["Ws.Save"],
        "Ws.SaveEach": ops["Ws.SaveEach"],
        "Ws.Connect": ops["Ws.Connect"],
        "Ws.Guarded": ops["Ws.Guarded"],
        "Ws.Flagged": ops["Ws.Flagged"],
        "Ws.Stall": ops["Ws.Stall"]
      });
      const http = useService("HttpServer" as any) as any;
      await http.start("127.0.0.1", 0);
      await until(() => http.server?.listening);
      this.port = http.server.address().port;
    }
    return `127.0.0.1:${this.port}`;
  }

  @test
  async echoesOverAWebSocket() {
    state.closed = false;
    const ws = new WebSocket(`ws://${await this.url()}/ws/connect`, { headers: { authorization: "Bearer w1" } });
    const { messages, closed } = watch(ws);
    await new Promise(r => ws.on("open", r));
    await until(() => messages.length === 1);
    ws.send(JSON.stringify({ frame: "a" }));
    await until(() => messages.length === 2);
    ws.send(JSON.stringify({ frame: "bye" }));
    assert.strictEqual(await closed, 1000);
    assert.deepStrictEqual(messages, [{ frame: "hello Bearer w1" }, { frame: "echo a" }]);
    assert.ok(state.closed);
  }

  @test
  async checksAndListenersRunAsTheCaller() {
    /** What useContext() gives to each code called around the operation */
    const seen: string[] = [];
    const record = (name: string) => {
      const context = useContext<WebContext>();
      const caller = context.isGlobalContext()
        ? "system"
        : context.getHttpContext().getUniqueHeader("authorization", "none");
      seen.push(`${name} ${caller}`);
    };
    const authorizer: OperationAuthorizer = async () => {
      record("authorizer");
      return true;
    };
    const unsubscribe = (["Webda.BeforeOperation", "Webda.OperationSuccess"] as const).map(event =>
      useCoreEvents(event, () => record(event))
    );
    registerOperationAuthorizer(authorizer);
    try {
      const ws = new WebSocket(`ws://${await this.url()}/ws/connect`, { headers: { authorization: "Bearer c1" } });
      const { closed } = watch(ws);
      await new Promise(r => ws.on("open", r));
      ws.send(JSON.stringify({ frame: "bye" }));
      assert.strictEqual(await closed, 1000);
    } finally {
      unregisterOperationAuthorizer(authorizer);
      unsubscribe.forEach(stop => stop());
    }
    assert.deepStrictEqual(
      [...new Set(seen)],
      ["authorizer Bearer c1", "Webda.BeforeOperation Bearer c1", "Webda.OperationSuccess Bearer c1"]
    );
  }

  @test
  async upgradesWithAFailedServiceInTheMap() {
    // A service whose creation failed stays undefined in Core's map, before the HTTP server when it is declared
    // first: the upgrade must still find the server
    const services: Record<string, unknown> = useCore().getServices();
    const http = services["HttpServer"];
    delete services["HttpServer"];
    services["Broken"] = undefined;
    services["HttpServer"] = http;
    try {
      const ws = new WebSocket(`ws://${await this.url()}/ws/connect`, { headers: { authorization: "Bearer w2" } });
      const { messages, closed } = watch(ws);
      await new Promise(r => ws.on("open", r));
      await until(() => messages.length === 1);
      ws.send(JSON.stringify({ frame: "bye" }));
      assert.strictEqual(await closed, 1000);
      assert.deepStrictEqual(messages, [{ frame: "hello Bearer w2" }]);
    } finally {
      delete services["Broken"];
    }
  }

  @test
  async clientStreamingOperationsGetNoRestRoute() {
    await this.url();
    registerOperation("Ws.Sum", {
      service: "Ws",
      method: "stall",
      input: "Ws.Frame",
      output: "void",
      streaming: "client"
    });
    registerOperation("Ws.Plain", { service: "Ws", method: "stall", input: "void", output: "void" });
    const ops = useInstanceStorage().operations;
    const rest: any = useService("RESTService" as any);
    const added: string[] = [];
    const addRoute = rest.addRoute;
    rest.addRoute = (path: string, ...args: any[]) => {
      added.push(path);
      return addRoute.call(rest, path, ...args);
    };
    try {
      rest.exposeServiceOperations({ "Ws.Sum": ops["Ws.Sum"], "Ws.Plain": ops["Ws.Plain"] });
    } finally {
      rest.addRoute = addRoute;
    }
    assert.ok(
      added.some(path => path.endsWith("ws/plain")),
      `a normal operation keeps its route: ${added}`
    );
    assert.ok(!added.some(path => path.endsWith("ws/sum")), `no route for a client stream: ${added}`);
  }

  @test
  async plainHttpGets426() {
    const res = await fetch(`http://${await this.url()}/ws/connect`, { method: "PUT", body: "{}" });
    assert.strictEqual(res.status, 426);
  }

  @test
  async errorsAndBadMessagesCloseWithACode() {
    const url = await this.url();
    const failing = new WebSocket(`ws://${url}/ws/connect`);
    const one = watch(failing);
    await new Promise(r => failing.on("open", r));
    failing.send(JSON.stringify({ frame: "fail" }));
    assert.strictEqual(await one.closed, 4404);

    const garbled = new WebSocket(`ws://${url}/ws/connect`);
    const two = watch(garbled);
    await new Promise(r => garbled.on("open", r));
    garbled.send("{not json");
    assert.strictEqual(await two.closed, 4400);

    const invalid = new WebSocket(`ws://${url}/ws/connect`);
    const three = watch(invalid);
    await new Promise(r => invalid.on("open", r));
    invalid.send(JSON.stringify({ frame: 42 }));
    assert.strictEqual(await three.closed, 4400);
  }

  @test
  async brokenConnectionsDoNotStopTheProcess() {
    const url = await this.url();
    const errors: string[] = [];
    const previous = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    const collect = (err: Error) => errors.push(err.message);
    process.on("uncaughtException", collect);
    const router = useRouter();
    const check = router.checkRequest;
    let checking = false;
    let release = false;
    router.checkRequest = async () => {
      checking = true;
      await until(() => release);
      return true;
    };
    const upgrade = (after: number[] = []) => {
      const socket = connect(this.port, "127.0.0.1");
      socket.on("error", () => {});
      const request = [
        "GET /ws/connect HTTP/1.1",
        `Host: ${url}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${Buffer.alloc(16).toString("base64")}`,
        "\r\n"
      ].join("\r\n");
      socket.write(Buffer.concat([Buffer.from(request), Buffer.from(after)]));
      return socket;
    };
    try {
      // The client is gone while its request is checked
      const reset = upgrade();
      await until(() => checking);
      reset.resetAndDestroy();
      await new Promise(r => setTimeout(r, 100));
      release = true;
      // A malformed frame, received with the request
      const received: Buffer[] = [];
      const malformed = upgrade([0xf1, 0x80, 0, 0, 0, 0]);
      malformed.on("data", data => received.push(data));
      await until(() => Buffer.concat(received).includes(Buffer.from([0x88, 0x02, 0x03, 0xea])));
      malformed.destroy();
      await new Promise(r => setTimeout(r, 50));
    } finally {
      router.checkRequest = check;
      process.off("uncaughtException", collect);
      previous.forEach(listener => process.on("uncaughtException", listener));
    }
    assert.deepStrictEqual(errors, []);
  }

  @test
  async refusesUpgradesRejectedByRequestFilters() {
    const url = await this.url();
    const router = useRouter();
    const check = router.checkRequest;
    router.checkRequest = async () => false;
    try {
      const ws = new WebSocket(`ws://${url}/ws/connect`);
      const status = await new Promise<number>(resolve =>
        ws.on("unexpected-response", (_req, res) => resolve(res.statusCode!))
      );
      assert.strictEqual(status, 403);
    } finally {
      router.checkRequest = check;
    }
  }

  @test
  async refusesAForbiddenUpgrade() {
    const ws = new WebSocket(`ws://${await this.url()}/ws/guarded`);
    const status = await new Promise<number>(resolve =>
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode!))
    );
    assert.strictEqual(status, 403);
  }

  @test
  async refusesADisabledUpgradeWith404() {
    const disabled: string[] = [];
    const off = useCoreEvents("Webda.OperationDisabled", ({ operationId, flag }) => {
      disabled.push(`${operationId} ${flag}`);
    });
    try {
      const ws = new WebSocket(`ws://${await this.url()}/ws/flagged`);
      const status = await new Promise<number>(resolve =>
        ws.on("unexpected-response", (_req, res) => resolve(res.statusCode!))
      );
      assert.strictEqual(status, 404);
    } finally {
      off();
    }
    // Reported as the call of a disabled operation is over HTTP
    assert.deepStrictEqual(disabled, ["Ws.Flagged ws-disabled-flag"]);
  }

  @test
  async theCallerIsAuthorizedOnceAndARefusalHasTheEventsOfACall() {
    const url = await this.url();
    const asked: string[] = [];
    let answer: true | string | Error = true;
    const always: OperationAuthorizer = async (_ctx, operationId, _operation, { probe }) => {
      asked.push(`always ${operationId} ${probe}`);
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const withInput: OperationAuthorizer = async (_ctx, operationId, _operation, { probe }) => {
      asked.push(`input ${operationId} ${probe}`);
      return true;
    };
    const events: string[] = [];
    const stops = (["Webda.OperationRefused", "Webda.OperationFailure", "Webda.OperationSuccess"] as const).map(name =>
      useCoreEvents(name, ({ operationId, context }: any) => {
        events.push(`${name} ${operationId} ${context.getTransport()}`);
      })
    );
    registerOperationAuthorizer(always, { needsInput: false });
    registerOperationAuthorizer(withInput);
    const refused = (path: string) =>
      new Promise<number>(resolve =>
        new WebSocket(`ws://${url}${path}`).on("unexpected-response", (_req, res) => resolve(res.statusCode!))
      );
    try {
      // Accepted: each authorizer decides once, for the call
      const ws = new WebSocket(`ws://${url}/ws/connect`);
      const { closed } = watch(ws);
      await new Promise(r => ws.on("open", r));
      ws.send(JSON.stringify({ frame: "bye" }));
      assert.strictEqual(await closed, 1000);
      await until(() => events.length === 1);
      assert.deepStrictEqual(asked, ["always Ws.Connect false", "input Ws.Connect false"]);
      assert.deepStrictEqual(events, ["Webda.OperationSuccess Ws.Connect websocket"]);

      // Refused by an authorizer: an HTTP answer, nothing started, the two events of a refused call
      asked.length = events.length = 0;
      const started = state.started;
      answer = "not today";
      assert.strictEqual(await refused("/ws/connect"), 403);
      assert.deepStrictEqual(asked, ["always Ws.Connect false"]);
      assert.deepStrictEqual(events, [
        "Webda.OperationRefused Ws.Connect websocket",
        "Webda.OperationFailure Ws.Connect websocket"
      ]);
      assert.strictEqual(state.started, started, "the operation did not start");

      // The status an authorizer throws is the answer
      events.length = 0;
      answer = new WebdaError.TooManyRequests("slow down");
      assert.strictEqual(await refused("/ws/connect"), 429);
      assert.deepStrictEqual(events, [
        "Webda.OperationRefused Ws.Connect websocket",
        "Webda.OperationFailure Ws.Connect websocket"
      ]);
      answer = new WebdaError.ServiceUnavailable("store down");
      assert.strictEqual(await refused("/ws/connect"), 503);

      // Refused by the permission of the operation
      events.length = 0;
      answer = true;
      assert.strictEqual(await refused("/ws/guarded"), 403);
      assert.deepStrictEqual(events, [
        "Webda.OperationRefused Ws.Guarded websocket",
        "Webda.OperationFailure Ws.Guarded websocket"
      ]);
    } finally {
      unregisterOperationAuthorizer(always);
      unregisterOperationAuthorizer(withInput);
      stops.forEach(stop => stop());
    }
  }

  @test
  async aNodeOpensABoundedNumberOfSockets() {
    const url = await this.url();
    const rest = useService("RESTService" as any) as any;
    const router = useRouter();
    const check = router.checkRequest;
    let release = false;
    const attempt = (ws: WebSocket) =>
      new Promise<number | string>(resolve =>
        ws.once("unexpected-response", (_req, res) => resolve(res.statusCode!)).once("open", () => resolve("open"))
      );
    rest.parameters.webSocketMaxSockets = 2;
    try {
      const first = new WebSocket(`ws://${url}/ws/connect`);
      assert.strictEqual(await attempt(first), "open");
      // An upgrade that is still checked has its place
      router.checkRequest = async () => {
        await until(() => release);
        return true;
      };
      const second = new WebSocket(`ws://${url}/ws/connect`);
      const pending = attempt(second);
      await until(() => rest.webSockets === 2);
      router.checkRequest = check;
      assert.strictEqual(await attempt(new WebSocket(`ws://${url}/ws/connect`)), 503);
      release = true;
      assert.strictEqual(await pending, "open");
      // A socket that closes frees its place
      const closed = watch(first).closed;
      first.send(JSON.stringify({ frame: "bye" }));
      await closed;
      await until(() => rest.webSockets === 1);
      const third = new WebSocket(`ws://${url}/ws/connect`);
      assert.strictEqual(await attempt(third), "open");
      second.close();
      third.close();
      await until(() => rest.webSockets === 0);
    } finally {
      release = true;
      router.checkRequest = check;
      delete rest.parameters.webSocketMaxSockets;
    }
  }

  @test
  async aRefusalAfterTheUpgradeClosesTheSocket() {
    const url = await this.url();
    // What refuses once the caller is authorized comes after the upgrade is accepted
    const off = useCoreEvents("Webda.BeforeOperation", () => {
      throw new WebdaError.Forbidden("Not now");
    });
    try {
      const started = state.started;
      const { closed } = watch(new WebSocket(`ws://${url}/ws/connect`));
      assert.strictEqual(await closed, 4403);
      assert.strictEqual(state.started, started, "the operation did not start");
    } finally {
      off();
    }
  }

  @test
  async anUpgradeTheSocketServerRefusesEndsTheCall() {
    await this.url();
    const failures: string[] = [];
    const off = useCoreEvents("Webda.OperationFailure", ({ error }: any) => {
      failures.push(error.name);
    });
    const socket = connect(this.port, "127.0.0.1");
    try {
      const received: Buffer[] = [];
      socket.on("data", data => received.push(data));
      // No Sec-WebSocket-Key
      socket.write(
        [
          "GET /ws/connect HTTP/1.1",
          "Host: localhost",
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Version: 13",
          "\r\n"
        ].join("\r\n")
      );
      await until(() => failures.length === 1);
      assert.deepStrictEqual(failures, ["OperationCancelledError"]);
      assert.ok(Buffer.concat(received).toString().startsWith("HTTP/1.1 400"), Buffer.concat(received).toString());
    } finally {
      off();
      socket.destroy();
    }
  }

  @test
  async clientCloseEndsTheGenerator() {
    state.closed = false;
    const ws = new WebSocket(`ws://${await this.url()}/ws/connect`);
    const { messages } = watch(ws);
    await new Promise(r => ws.on("open", r));
    await until(() => messages.length === 1);
    ws.close();
    await until(() => state.closed);
  }

  @test
  async operationRaisedCancelWithAConnectedClientClosesWithAnError() {
    state.closed = false;
    const ws = new WebSocket(`ws://${await this.url()}/ws/connect`);
    const { closed } = watch(ws);
    await new Promise(r => ws.on("open", r));
    ws.send(JSON.stringify({ frame: "cancel" }));
    assert.strictEqual(await closed, 1011);
    assert.ok(state.closed);
  }

  @test
  async contextThrowsOnceTheSocketIsGoneAndDrainedLeavesNoListener() {
    const socket: any = new EventEmitter();
    Object.assign(socket, { readyState: 1, bufferedAmount: 0, send: (_t: string, cb: (e?: Error) => void) => cb() });
    const ctx = new WebSocketOperationContext(new HttpContext("localhost", "GET", "/ws"), socket);
    ctx.setExtension("operationStreaming", true);
    assert.strictEqual(ctx.write({ a: 1 }), true);
    for (let i = 0; i < 20; i++) await ctx.drained();
    assert.strictEqual(socket.listenerCount("close"), 0);
    // Closed while waiting for the flush
    socket.send = () => {
      // never flushed
    };
    ctx.write({ a: 2 });
    const waiting = ctx.drained();
    socket.readyState = 3;
    socket.emit("close");
    await assert.rejects(waiting, WebdaError.OperationCancelledError);
    assert.strictEqual(socket.listenerCount("close"), 0);
    assert.throws(() => ctx.write({ a: 3 }), WebdaError.OperationCancelledError);
    await assert.rejects(ctx.drained(), WebdaError.OperationCancelledError);
  }

  @test
  async requestFiltersApplyToTheUpgrade() {
    const url = await this.url();
    useRouter().registerRequestFilter({
      checkRequest: async ctx => ctx.getHttpContext().getUniqueHeader("origin") !== "http://evil.example"
    });
    state.started = 0;
    const evil = new WebSocket(`ws://${url}/ws/connect`, { origin: "http://evil.example" });
    const status = await new Promise<number>(resolve =>
      evil.on("unexpected-response", (_req, res) => resolve(res.statusCode!))
    );
    assert.strictEqual(status, 403);
    assert.strictEqual(state.started, 0, "the operation must not run");
    const good = new WebSocket(`ws://${url}/ws/connect`, { origin: `http://${url}` });
    const { messages } = watch(good);
    await new Promise(r => good.on("open", r));
    await until(() => messages.length === 1);
    good.close();
  }

  @test
  async oversizedMessageClosesTheSocketAndCancels() {
    state.closed = false;
    const ws = new WebSocket(`ws://${await this.url()}/ws/connect`);
    const { messages, closed } = watch(ws);
    await new Promise(r => ws.on("open", r));
    await until(() => messages.length === 1);
    ws.send(JSON.stringify({ frame: "x".repeat(4000) }));
    assert.strictEqual(await closed, 1009);
    await until(() => state.closed);
  }

  @test
  async floodingAnOperationThatDoesNotReadClosesWith4413() {
    state.closed = false;
    let release!: () => void;
    state.gate = new Promise<void>(resolve => (release = resolve));
    const ws = new WebSocket(`ws://${await this.url()}/ws/stall`);
    const { messages, closed } = watch(ws);
    await new Promise(r => ws.on("open", r));
    await until(() => messages.length === 1);
    for (let i = 0; i < 200; i++) ws.send(JSON.stringify({ frame: `m${i}` }));
    assert.strictEqual(await closed, 4413);
    // Cancelled: its next write throws and its finally runs
    release();
    await until(() => state.closed);
  }

  @test
  async floodingBytesUnderTheMessageCapClosesWith4413() {
    state.closed = false;
    let release!: () => void;
    state.gate = new Promise<void>(resolve => (release = resolve));
    const ws = new WebSocket(`ws://${await this.url()}/ws/stall`);
    const { messages, closed, reasons } = watch(ws);
    await new Promise(r => ws.on("open", r));
    await until(() => messages.length === 1);
    // 15 messages of ~1.5 KB: under the 50 messages cap, over the 20000 bytes one
    for (let i = 0; i < 15; i++) ws.send(JSON.stringify({ frame: "x".repeat(1500) }));
    assert.strictEqual(await closed, 4413);
    assert.strictEqual(reasons[0], "Too many queued bytes");
    release();
    await until(() => state.closed);
  }

  @test
  async theInputOfACutSocketFails() {
    const run = async (leave: (ws: WebSocket) => void) => {
      state.end = undefined;
      const ws = new WebSocket(`ws://${await this.url()}/ws/connect`);
      const { messages } = watch(ws);
      ws.on("error", () => {});
      await until(() => messages.length === 1);
      leave(ws);
      await until(() => state.end !== undefined);
      return state.end;
    };
    assert.strictEqual(await run(ws => ws.close()), "complete");
    assert.strictEqual(await run(ws => ws.close(1000)), "complete");
    assert.strictEqual(await run(ws => ws.close(4000)), "OperationCancelledError");
    assert.strictEqual(await run(ws => ws.terminate()), "OperationCancelledError");
  }

  @test
  async messagesAreSanitizedAndValidatedLikeAUnaryInput() {
    const url = await this.url();
    const unary = async (note: string) => {
      state.notes = [];
      const response = await fetch(`http://${url}/ws/save`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: `{"note":${note}}`
      });
      return { ok: response.ok, note: state.notes[0] };
    };
    const streamed = async (note: string) => {
      state.notes = [];
      const ws = new WebSocket(`ws://${url}/ws/saveeach`);
      const { closed, messages, reasons } = watch(ws);
      await new Promise(resolve => ws.on("open", resolve));
      ws.send(note);
      const code = await Promise.race([closed, until(() => messages.length > 0).then(() => 1000)]);
      ws.close();
      return { ok: code === 1000, note: state.notes[0], code, reason: reasons[0] };
    };
    const note =
      '{"title":"<b>t</b>","body":"<b>b</b><script>s</script>","source":"a <i>b</i> & [c](javascript:d)",' +
      '"raw":"<b>r</b>","tags":["<u>1</u>"],"__proto__":{"a":1}}';
    const expected = {
      title: "t",
      body: "<b>b</b>",
      source: "a &lt;i>b&lt;/i> & [c](#)",
      raw: "<b>r</b>",
      tags: ["1"]
    };
    assert.deepStrictEqual(await unary(note), { ok: true, note: expected });
    assert.deepStrictEqual((await streamed(note)).note, expected);
    // An attribute that is not in the schema (one a client cannot write), a wrong type, too many levels, a text that
    // takes too much to parse
    for (const [refused, reason] of [
      ['{"title":"a","owner":"me"}', /additional properties/],
      ['{"title":1}', /must be string/],
      [`{"title":"a","tags":${"[".repeat(1001)}${"]".repeat(1001)}}`, /nests more than 1000 levels/],
      [JSON.stringify({ title: "a", source: ">".repeat(1000) }), /source: Markdown nests/]
    ] as [string, RegExp][]) {
      assert.deepStrictEqual(await unary(refused), { ok: false, note: undefined }, refused.slice(0, 40));
      const result = await streamed(refused);
      assert.strictEqual(result.code, 4400, refused.slice(0, 40));
      assert.match(result.reason, reason);
      assert.strictEqual(result.note, undefined);
    }
  }

  @test
  async internalErrorsAreHidden() {
    const ws = new WebSocket(`ws://${await this.url()}/ws/connect`);
    const { closed, reasons } = watch(ws);
    await new Promise(r => ws.on("open", r));
    ws.send(JSON.stringify({ frame: "boom" }));
    assert.strictEqual(await closed, 1011);
    assert.strictEqual(reasons[0], "Internal server error");
  }

  @test
  async longMultiByteReasonsAreTruncatedOnACharacter() {
    const ws = new WebSocket(`ws://${await this.url()}/ws/connect`);
    const { closed, reasons } = watch(ws);
    await new Promise(r => ws.on("open", r));
    ws.send(JSON.stringify({ frame: "longfail" }));
    assert.strictEqual(await closed, 4400);
    assert.ok(Buffer.byteLength(reasons[0]) <= 123);
    assert.ok(reasons[0].startsWith("éé") && !reasons[0].includes("�"));
    assert.strictEqual(truncateUtf8("ééé", 3), "é");
    assert.strictEqual(truncateUtf8("abc", 3), "abc");
  }

  @test
  async routesAreMatchedRelativeToThePrefixAndTemplatesAreSkipped() {
    await this.url();
    const rest = useService("RESTService" as any) as any;
    assert.strictEqual(rest.webSocketOperationOf("/ws/connect?a=b"), "Ws.Connect");
    assert.strictEqual(rest.webSocketOperationOf("/prod/ws/connect", "/prod"), "Ws.Connect");
    assert.strictEqual(rest.webSocketOperationOf("/production/ws/connect", "/prod"), undefined);
    assert.strictEqual(rest.webSocketOperationOf("/other"), undefined);
    registerOperation("Ws.Templated", {
      service: "Ws",
      method: "connect",
      input: "Ws.Frame",
      output: "Ws.Frame",
      rest: { method: "get", path: "/tpl/{id}" }
    } as any);
    const warnings: string[] = [];
    const log = rest.log;
    rest.log = (level: string, ...args: any[]) => {
      if (level === "WARN") warnings.push(args.join(" "));
      return log.call(rest, level, ...args);
    };
    rest.exposeServiceOperations({ "Ws.Templated": useInstanceStorage().operations["Ws.Templated"] });
    rest.log = log;
    assert.ok(![...rest.webSocketRoutes.values()].includes("Ws.Templated"));
    assert.ok(warnings.some(w => w.includes("Ws.Templated")));
  }

  @test
  async guardedOperationIsReachableWithASessionAndSeesIt() {
    const sessions = useService("SessionManager" as any) as any;
    const load = sessions.load;
    let loads = 0;
    sessions.load = async (ctx: WebContext) => {
      loads++;
      const session = new Session();
      if (ctx.getHttpContext().getUniqueHeader("authorization") === "Bearer alice") session.userId = "alice";
      return session;
    };
    try {
      const ws = new WebSocket(`ws://${await this.url()}/ws/guarded`, { headers: { authorization: "Bearer alice" } });
      const { messages } = watch(ws);
      await new Promise(r => ws.on("open", r));
      await until(() => messages.length === 1);
      ws.send(JSON.stringify({ frame: "who" }));
      await until(() => messages.length === 2);
      assert.deepStrictEqual(messages[1], { frame: "user alice" });
      assert.strictEqual(loads, 1, "the session is loaded once");
      ws.close();
    } finally {
      sessions.load = load;
    }
  }

  @test
  async upgradeListenerIsAttachedOnceAndOnlyWithRoutes() {
    const rest = useService("RESTService" as any) as any;
    const server: any = new EventEmitter();
    const routes = new Map(rest.webSocketRoutes);
    rest.webSocketRoutes.clear();
    rest.attachWebSockets(server, useInstanceStorage());
    assert.strictEqual(server.listenerCount("upgrade"), 0);
    routes.forEach((op, path) => rest.webSocketRoutes.set(path, op));
    rest.webSocketRoutes.set("/ws/connect", "Ws.Connect");
    rest.attachWebSockets(server, useInstanceStorage());
    rest.attachWebSockets(server, useInstanceStorage());
    assert.strictEqual(server.listenerCount("upgrade"), 1);
    // An unknown path is left alone
    const socket: any = {
      destroyed: false,
      destroy: () => (socket.destroyed = true),
      end: () => (socket.destroyed = true)
    };
    server.emit("upgrade", { url: "/graphql" }, socket, Buffer.alloc(0));
    assert.strictEqual(socket.destroyed, false);
  }

  @test
  async routesAreMatchedWithOrWithoutTheGlobalRoutePrefix() {
    await this.url();
    const rest = useService("RESTService" as any) as any;
    const parameters: any = useParameters();
    const previous = parameters.routePrefix;
    parameters.routePrefix = "/api";
    try {
      assert.strictEqual(rest.webSocketOperationOf("/api/ws/connect"), "Ws.Connect");
      assert.strictEqual(rest.webSocketOperationOf("/ws/connect"), "Ws.Connect");
      // The prefix alone is the root
      assert.strictEqual(rest.webSocketOperationOf("/api"), undefined);
      rest.webSocketRoutes.set("/", "Ws.Connect");
      assert.strictEqual(rest.webSocketOperationOf("/api"), "Ws.Connect");
    } finally {
      rest.webSocketRoutes.delete("/");
      parameters.routePrefix = previous;
    }
  }

  @test
  async upgradeOnAServerNoServiceOwnsIsRefused() {
    await this.url();
    const rest = useService("RESTService" as any) as any;
    const server: any = new EventEmitter();
    rest.webSocketRoutes.set("/", "Ws.Connect");
    try {
      rest.attachWebSockets(server, useInstanceStorage());
      let answer = "";
      const socket: any = { end: (data: string) => (answer = data), destroy: () => (answer = "destroyed") };
      // A request without URL is the root
      server.emit("upgrade", {}, socket, Buffer.alloc(0));
      await until(() => answer !== "");
      assert.ok(answer.startsWith("HTTP/1.1 400 Bad Request"), answer);
    } finally {
      rest.webSocketRoutes.delete("/");
    }
  }

  @test
  async fragmentedMessagesAndFailedSendsDoNotStopTheOperation() {
    await this.url();
    const rest = useService("RESTService" as any) as any;
    const socket = new FakeSocket();
    // The first message cannot be sent: it is only reported to an operation waiting for the drain
    socket.failSend = true;
    const done = rest.runWebSocketOperation(
      "Ws.Connect",
      new HttpContext("localhost", "GET", "/ws/connect"),
      async () => socket
    );
    await until(() => socket.sent.length === 1);
    socket.failSend = false;
    // A message received as fragments
    socket.emit("message", [Buffer.from(JSON.stringify({ frame: "a" }))]);
    await until(() => socket.sent.length === 2);
    socket.emit("message", Buffer.from(JSON.stringify({ frame: "bye" })));
    await done;
    assert.deepStrictEqual(
      socket.sent.map(m => JSON.parse(m)),
      [{ frame: "hello none" }, { frame: "echo a" }]
    );
    assert.strictEqual(socket.closed?.code, 1000);
  }

  @test
  async plainResultIsSentAsOneMessageAndServerErrorsKeepTheirStatus() {
    await this.url();
    registerOperation("Ws.Reply", { service: "Ws", method: "reply", input: "void", output: "void" });
    const rest = useService("RESTService" as any) as any;
    const run = async () => {
      const socket = new FakeSocket();
      await rest.runWebSocketOperation(
        "Ws.Reply",
        new HttpContext("localhost", "GET", "/ws/reply"),
        async () => socket
      );
      return socket;
    };
    try {
      state.reply = { frame: "done" };
      let socket = await run();
      assert.deepStrictEqual(
        socket.sent.map(m => JSON.parse(m)),
        [{ frame: "done" }]
      );
      assert.strictEqual(socket.closed?.code, 1000);

      state.reply = undefined;
      socket = await run();
      assert.deepStrictEqual(socket.sent, []);
      assert.strictEqual(socket.closed?.code, 1000);

      // A 5xx keeps its status in the close code, never its message
      state.replyError = new WebdaError.ServiceUnavailable("database password");
      socket = await run();
      assert.deepStrictEqual(socket.closed, { code: 4503, reason: "Internal server error" });
    } finally {
      state.reply = undefined;
      state.replyError = undefined;
    }
  }
}
