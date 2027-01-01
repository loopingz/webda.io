import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as http from "node:http";
import { vi } from "vitest";
import WebSocket from "ws";

const seen = vi.hoisted(() => ({ validated: [] as string[], sanitized: 0 }));
vi.mock("../schemas/hooks.js", async importOriginal => {
  const original = await importOriginal<any>();
  return {
    ...original,
    validateSchema: (name: string, ...args: any[]) => {
      seen.validated.push(name);
      return original.validateSchema(name, ...args);
    }
  };
});
vi.mock("../contexts/sanitize.js", async importOriginal => {
  const original = await importOriginal<any>();
  return {
    ...original,
    sanitizeInputWith: (...args: any[]) => {
      seen.sanitized++;
      return original.sanitizeInputWith(...args);
    }
  };
});

import { registerSchema } from "../schemas/hooks.js";
import { useApplication } from "../application/hooks.js";
import { useService } from "./hooks.js";
import { useInstanceStorage } from "./instancestorage.js";
import {
  addOperationRenewal,
  callOperation,
  canCallOperation,
  getAuthorizerOptions,
  registerOperation,
  registerOperationAuthorizer,
  renewOperationAccess,
  unregisterOperationAuthorizer,
  type OperationAuthorizer
} from "./operations.js";
import { useContext } from "../contexts/execution.js";
import { OPERATION_RENEWAL } from "../session/live.js";
import { useCoreEvents, waitCoreEvent } from "../events/events.js";
import { SimpleOperationContext } from "../contexts/simplecontext.js";
import { WebdaApplicationTest } from "../test/index.js";
import { TestApplication } from "../test/objects.js";
import { HttpServer } from "../services/httpserver.service.js";
import { InsufficientScope, scopeAuthorizer } from "../services/scopeauthorizer.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { Session } from "../session/session.js";
import * as WebdaError from "../errors/errors.js";

const state = {
  calls: [] as any[],
  canAct: true,
  check: undefined as undefined | ((context: any) => boolean)
};

/** Operations that record how they are called */
class OrderFixtureService extends Service {
  /**
   * @param params - the raw parameters
   * @returns the parameters
   */
  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  /**
   * @param params - the raw parameters
   * @returns them
   */
  static filterParameters(params: any) {
    return params;
  }

  /**
   * @param args - the arguments
   * @returns the first argument
   */
  async run(...args: any[]) {
    state.calls.push(args);
    return { done: true };
  }

  /**
   * @param n - the number of chunks
   * @yields the chunks
   */
  async *repeat(n: number) {
    for (let i = 0; i < n; i++) yield { i };
  }

  /**
   * @param frames - the messages
   * @yields each of them
   */
  async *echo(frames: AsyncIterable<{ n: number }>) {
    for await (const frame of frames) yield frame;
  }
}

/** A model whose static action is guarded by its static `canAct` */
class Guarded {
  /**
   * @param context - the caller context
   * @returns whether the action is allowed
   */
  static canAct(context: any) {
    return state.check ? state.check(context) : state.canAct;
  }

  /**
   * @param n - the input
   * @returns it
   */
  static async rebuild(n: number) {
    return { n };
  }
}

/**
 * @param name - the schema name
 * @param value - the schema
 */
function schema(name: string, value: any): void {
  useApplication().getSchemas()[name] = value;
  try {
    registerSchema(name, value);
  } catch {
    // registered by a previous test
  }
}

const BODIES: Record<string, string> = {
  valid: JSON.stringify({ n: 1 }),
  invalid: JSON.stringify({ n: "<b>not a number</b>" }),
  malformed: "{ not json",
  huge: JSON.stringify({ n: "<i>".repeat(500_000) })
};

@suite
class AuthorizationOrderTest extends WebdaApplicationTest {
  port: number;
  authorizers: OperationAuthorizer[] = [];

  /** @returns the configuration */
  getTestConfiguration(): any {
    return {
      services: {
        Order: { type: "Webda/OrderFixtureService" },
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        RESTService: { type: "Webda/RESTOperationsTransport", queryMethod: "PUT" }
      }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/OrderFixtureService", OrderFixtureService);
    app.addModda("Webda/HttpServer", HttpServer);
  }

  /** Register the operations and start the server */
  async beforeEach(): Promise<void> {
    await super.beforeEach();
    if (!this.port) {
      const input = { type: "object", properties: { n: { type: "number" } }, required: ["n"] };
      schema("Order.Input", input);
      schema("Order.Frame", { ...input, "x-webda-stream": true });
      schema("Order.Query", { type: "object", properties: { query: { type: "string" }, count: { type: "boolean" } } });
      schema("Order.Child", { type: "object", properties: { n: { type: "number" }, parent: { type: "string" } } });
      const op = (id: string, extra: any) => registerOperation(id, { service: "Order", method: "run", ...extra });
      op("Order.Run", { input: "Order.Input", output: "void" });
      op("Order.Declared", { input: "Order.Input", output: "void", permission: "userId = 'nobody'" });
      op("Order.Mfa", { input: "Order.Input", output: "void", maxMfaAge: 60 });
      op("Order.Repeat", { method: "repeat", input: "Order.Input", output: "Order.Frame" });
      op("Order.Echo", { method: "echo", input: "Order.Frame", output: "Order.Frame" });
      op("Child.Create", { input: "Order.Child", output: "void" });
      op("Child.Query", { input: "Order.Query", output: "void" });
      vi.spyOn(useApplication() as any, "getModel").mockImplementation(() => Guarded);
      registerOperation("Guarded.Rebuild", {
        model: "Test/Guarded",
        method: "rebuild",
        input: "Order.Input",
        output: "void"
      } as any);
      const rest = useService("RESTService" as any) as any;
      const ops = useInstanceStorage().operations;
      rest.exposeServiceOperations(
        Object.fromEntries(Object.entries(ops).filter(([id]) => /^(Order|Guarded)\./.test(id)))
      );
      rest.exposeCreateRoute("/parents/{pid.0}/children", "Child", "Child", 1, "parent", ops);
      rest.exposeQueryRoute("/parents/{pid.0}/children", "Child", "Child", "Child", 1, "parent", ops);
      const server = useService("HttpServer" as any) as any;
      await server.start("127.0.0.1", 0);
      for (let i = 0; i < 500 && !server.server?.listening; i++) await new Promise(r => setTimeout(r, 10));
      this.port = server.server.address().port;
    }
    state.calls = [];
    state.canAct = true;
    this.forget();
  }

  /** Remove the authorizers of the test */
  async afterEach(): Promise<void> {
    this.authorizers.splice(0).forEach(unregisterOperationAuthorizer);
    await super.afterEach();
  }

  /** Forget what was validated and sanitized */
  forget(): void {
    seen.validated = [];
    seen.sanitized = 0;
  }

  /** @param authorizer - registered until the end of the test */
  authorize(authorizer: OperationAuthorizer): void {
    registerOperationAuthorizer(authorizer);
    this.authorizers.push(authorizer);
  }

  /**
   * @param method - the HTTP method
   * @param path - the path
   * @param body - what is sent of the body
   * @param length - the announced length, to send only a part of the body
   * @returns the status and the body of the answer
   */
  request(method: string, path: string, body: string, length?: number): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const headers = { "content-type": "application/json", "content-length": length ?? Buffer.byteLength(body) };
      const req = http.request({ host: "127.0.0.1", port: this.port, method, path, headers }, res => {
        let text = "";
        res.on("data", chunk => (text += chunk));
        res.on("end", () => {
          if (length !== undefined) req.destroy();
          resolve({ status: res.statusCode, body: text });
        });
      });
      req.on("error", reject);
      if (length === undefined) {
        req.end(body);
      } else {
        req.write(body);
      }
    });
  }

  /**
   * Check that a route answers the same refusal to every body, and reads none
   * @param method - the HTTP method
   * @param path - the path
   * @param status - the expected status
   */
  async refusesEveryBody(method: string, path: string, status: number): Promise<void> {
    const answers = new Set<string>();
    for (const [name, body] of Object.entries(BODIES)) {
      const answer = await this.request(method, path, body);
      assert.strictEqual(answer.status, status, `${method} ${path} ${name}: ${answer.body}`);
      answers.add(answer.body);
    }
    // The answer does not wait for the body
    const partial = await this.request(method, path, "{", 5_000_000);
    assert.strictEqual(partial.status, status);
    answers.add(partial.body);
    assert.strictEqual(answers.size, 1, "the refusal does not depend on the body");
    assert.deepStrictEqual(seen, { validated: [], sanitized: 0 });
    assert.deepStrictEqual(state.calls, []);
  }

  @test
  async restRefusesBeforeTheBody() {
    await this.refusesEveryBody("PUT", "/order/declared", 403);
    await this.refusesEveryBody("PUT", "/order/mfa", 401);
    state.canAct = false;
    await this.refusesEveryBody("PUT", "/guarded/rebuild", 403);
  }

  @test
  async restAsksTheAuthorizersBeforeTheBody() {
    const options: any[] = [];
    // Never looks at the input: asked once, exactly
    this.authorize(
      Object.assign(
        async (_context: any, _id: string, _operation: any, opts: any) => {
          options.push(opts);
          return "no" as const;
        },
        { needsInput: false }
      )
    );
    await this.refusesEveryBody("PUT", "/order/run", 403);
    await this.refusesEveryBody("PUT", "/order/repeat", 403);
    await this.refusesEveryBody("POST", "/parents/p1/children", 403);
    await this.refusesEveryBody("PUT", "/parents/p1/children", 403);
    assert.ok(options.length === 20 && options.every(o => o.probe === false));
  }

  @test
  async restProbesAnAuthorizerThatNeedsTheInput() {
    this.authorize(async (_context, _id, _operation, { probe }) => (probe ? "never" : true));
    await this.refusesEveryBody("PUT", "/order/run", 403);
  }

  @test
  async restKeepsTheAnswersOfAnAuthorizedCaller() {
    const options: any[] = [];
    this.authorize(async (_context, id, _operation, opts) => {
      if (id === "Order.Run") options.push(opts);
      return opts.probe || id !== "Order.Run" || opts.input.n < 10 ? true : "too much";
    });
    assert.strictEqual((await this.request("PUT", "/order/run", BODIES.invalid)).status, 400);
    assert.deepStrictEqual(options.splice(0), [{ input: undefined, probe: true }], "not asked on an invalid input");
    assert.ok(seen.sanitized > 0 && seen.validated.includes("Order.Input"));
    assert.strictEqual((await this.request("PUT", "/order/run", '{"n":50}')).status, 403);
    assert.deepStrictEqual(options.splice(0), [
      { input: undefined, probe: true },
      { input: { n: 50 }, probe: false }
    ]);
    assert.strictEqual((await this.request("PUT", "/order/run", BODIES.valid)).status, 200);
    assert.deepStrictEqual(state.calls.splice(0), [[1]]);
    assert.deepStrictEqual(await this.request("PUT", "/order/repeat", '{"n":2}'), {
      status: 200,
      body: '{"i":0}\n{"i":1}\n'
    });
    assert.strictEqual((await this.request("PUT", "/guarded/rebuild", '{"n":2}')).body, '{"n":2}');
    assert.strictEqual((await this.request("PUT", "/guarded/rebuild", "{}")).status, 400);

    // The parent of the URL is on the created object and in the query
    assert.strictEqual((await this.request("POST", "/parents/p1/children", '{"n":3}')).status, 200);
    assert.deepStrictEqual(state.calls.splice(0), [[3, "p1"]]);
    assert.strictEqual((await this.request("PUT", "/parents/p1/children", '{"q":"n = 3","count":true}')).status, 200);
    const [query, count] = state.calls.splice(0)[0];
    assert.match(query, /n = 3/);
    assert.match(query, /parent = ['"]p1['"]/);
    assert.strictEqual(count, true);
    assert.strictEqual((await this.request("PUT", "/parents/p1/children", '{"q":"n = "}')).status, 400);
    assert.strictEqual((await this.request("PUT", "/parents/p1/children", '{"query":"n = 1"}')).status, 400);
    assert.deepStrictEqual(state.calls, []);
  }

  @test
  async anErrorOfAnEarlyAuthorizerIsKept() {
    this.authorize(scopeAuthorizer);
    const context = new SimpleOperationContext();
    await context.init();
    context.setSession(Object.assign(new Session(), { scopes: ["Other.*"] }));
    context.setInput(Buffer.from(BODIES.invalid));
    await assert.rejects(
      () => callOperation(context, "Order.Run"),
      (err: any) => err instanceof WebdaError.Forbidden && err.code === "insufficient_scope"
    );
    assert.deepStrictEqual(seen, { validated: [], sanitized: 0 });
  }

  @test
  async anAuthorizerThatDeclaresNoInputCannotReadIt() {
    // A wrong declaration: it would see no amount, and allow
    this.authorize(
      Object.assign(async (_c: any, _i: string, _o: any, options: any) => !(options.input?.n > 10) || "too much", {
        needsInput: false
      })
    );
    assert.strictEqual((await this.request("PUT", "/order/run", BODIES.valid)).status, 403);
    const context = new SimpleOperationContext();
    await context.init();
    assert.strictEqual(await canCallOperation(context, "Order.Run"), false);
    assert.strictEqual(await canCallOperation(context, "Order.Run", { input: { n: 1 } }), false);
  }

  @test
  async anAuthorizerIsRegisteredWithItsOptions() {
    const calls: boolean[] = [];
    const authorizer: OperationAuthorizer = async (_c, _i, _o, { probe }) => {
      calls.push(probe);
      return true;
    };
    // Asked once, exactly, before the input is read
    registerOperationAuthorizer(authorizer, { needsInput: false });
    this.authorizers.push(authorizer);
    assert.strictEqual(authorizer.needsInput, false);
    assert.strictEqual((await this.request("PUT", "/order/run", BODIES.valid)).status, 200);
    assert.deepStrictEqual(calls.splice(0), [false]);
    // Without option, what the function says is kept
    registerOperationAuthorizer(authorizer);
    registerOperationAuthorizer(authorizer, {});
    assert.strictEqual(authorizer.needsInput, false);
    // The last registration decides: in probe mode, then with the input
    registerOperationAuthorizer(authorizer, { needsInput: true });
    assert.strictEqual((await this.request("PUT", "/order/run", BODIES.valid)).status, 200);
    assert.deepStrictEqual(calls, [true, false]);
  }

  @test
  async aRenewalIsTheSameQuestionAskedAgain() {
    const authorizer: OperationAuthorizer = async () => true;
    const again = { input: { n: 1 }, probe: false, renewal: true };
    assert.strictEqual(getAuthorizerOptions(authorizer, again), again);
    const early: OperationAuthorizer = Object.assign(async () => true as const, { needsInput: false });
    const { renewal, probe } = getAuthorizerOptions(early, again)!;
    assert.deepStrictEqual({ renewal, probe }, { renewal: true, probe: false });
    assert.ok(!("renewal" in getAuthorizerOptions(early, { probe: false })!));
  }

  @test
  async aStreamRenewsTheOperationsItStandsFor() {
    const asked: any[] = [];
    let refuse = "";
    this.authorize(async (_context, id, _operation, { probe, renewal, input }) => {
      asked.push([id, probe, renewal, input]);
      return id !== refuse;
    });
    const context = new SimpleOperationContext();
    await context.init();
    await renewOperationAccess(context, "Order.Run", { input: { n: 1 } });
    // What is decided without the input is asked as when the stream opened
    await renewOperationAccess(context, "Order.Run", { step: "access" });
    assert.deepStrictEqual(asked, [
      ["Order.Run", false, true, { n: 1 }],
      ["Order.Run", true, undefined, undefined]
    ]);
    refuse = "Order.Run";
    await assert.rejects(
      () => renewOperationAccess(context, "Order.Run"),
      (err: any) => err instanceof WebdaError.Forbidden && err.message === "Order.Run PermissionDenied"
    );
    await assert.rejects(() => renewOperationAccess(context, "Order.Declared"), /Order.Declared PermissionDenied/);
    // It is asked after the operation of the stream, on the context of the stream
    const order: string[] = [];
    context.setExtension(OPERATION_RENEWAL, async () => void order.push("stream"));
    addOperationRenewal(context, async () => void order.push(useContext() === context ? "more" : "lost"));
    await context.getExtension(OPERATION_RENEWAL)();
    assert.deepStrictEqual(order, ["stream", "more"]);
    // A method that is called without its operation has nothing to renew before
    const alone = new SimpleOperationContext();
    addOperationRenewal(alone, async () => {
      throw new WebdaError.Forbidden("lost");
    });
    await assert.rejects(() => alone.getExtension(OPERATION_RENEWAL)(), /lost/);
  }

  @test
  async staticCanActSeesTheContextOfTheCall() {
    // What an authorizer learns from the input, or a listener, is on the context when the method is called
    const seenBy: any[] = [];
    state.check = context => {
      seenBy.push(context.getExtension("tainted"));
      return !context.getExtension("tainted");
    };
    let listen = false;
    const off = useCoreEvents("Webda.BeforeOperation", ({ context }) => {
      if (listen) context.setExtension("tainted", true);
    });
    try {
      assert.strictEqual((await this.request("PUT", "/guarded/rebuild", '{"n":2}')).status, 200);
      assert.strictEqual(seenBy.splice(0).length, 2, "before the input, then when the method is called");
      listen = true;
      assert.strictEqual((await this.request("PUT", "/guarded/rebuild", '{"n":2}')).status, 403);
      listen = false;
      this.authorize(async (context, _id, _operation, { probe, input }) => {
        if (!probe && input.n === 13) context.setExtension("tainted", true);
        return true;
      });
      assert.strictEqual((await this.request("PUT", "/guarded/rebuild", '{"n":13}')).status, 403);
      assert.strictEqual((await this.request("PUT", "/guarded/rebuild", '{"n":2}')).status, 200);
    } finally {
      off();
      state.check = undefined;
    }
  }

  @test
  async aRefusedCallIsReportedOnce() {
    const refused: string[] = [];
    const off = useCoreEvents("Webda.OperationRefused", ({ operationId }) => {
      refused.push(operationId);
    });
    try {
      await this.request("PUT", "/order/declared", BODIES.valid);
      await this.request("PUT", "/order/mfa", BODIES.valid);
      state.canAct = false;
      await this.request("PUT", "/guarded/rebuild", BODIES.valid);
      assert.deepStrictEqual(refused.splice(0), ["Order.Declared", "Order.Mfa", "Guarded.Rebuild"]);
      await this.request("PUT", "/order/run", BODIES.invalid);
      const context = new SimpleOperationContext();
      await context.init();
      assert.strictEqual(await canCallOperation(context, "Order.Declared"), false);
      assert.deepStrictEqual(refused, [], "neither an invalid input nor a listing");
      assert.strictEqual(await canCallOperation(context, "Order.Declared", { step: "access" }), false);
      assert.strictEqual(await canCallOperation(context, "Order.Mfa", { step: "access" }), false);
      this.authorize(async (_context, _id, _operation, { probe }) => probe || "no");
      await this.request("PUT", "/order/run", BODIES.valid);
      assert.deepStrictEqual(refused, ["Order.Declared", "Order.Mfa", "Order.Run"]);
    } finally {
      off();
    }
  }

  @test
  async aRefusalWaitsForItsListeners() {
    const context = new SimpleOperationContext();
    await context.init();
    const event = { context, operationId: "Order.Run" };
    // Nobody listens
    await waitCoreEvent("Webda.OperationRefused", event);
    const done: string[] = [];
    const listen = (listener: () => any) => useCoreEvents("Webda.OperationRefused", listener);
    const listeners = [
      listen(() => {
        done.push("sync");
      }),
      listen(() => {
        throw new Error("sync failure");
      }),
      listen(async () => {
        throw new Error("async failure");
      }),
      listen(async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
        done.push("slow");
      })
    ];
    try {
      await waitCoreEvent("Webda.OperationRefused", event);
      assert.deepStrictEqual(done, ["sync", "slow"]);
      listeners.push(listen(() => new Promise(() => {})));
      const start = Date.now();
      await waitCoreEvent("Webda.OperationRefused", event, 50);
      assert.ok(Date.now() - start >= 45);
      assert.deepStrictEqual(done, ["sync", "slow", "sync", "slow"]);
    } finally {
      listeners.forEach(off => off());
    }
  }

  @test
  async canCallOperationAsksOneStep() {
    const asked: string[] = [];
    this.authorize(
      Object.assign(
        async () => {
          asked.push("early");
          return true as const;
        },
        { needsInput: false }
      )
    );
    this.authorize(async (_context, _id, _operation, { probe, input }) => {
      asked.push(probe ? "probe" : `input ${input?.n}`);
      return true;
    });
    const context = new SimpleOperationContext();
    await context.init();
    assert.strictEqual(await canCallOperation(context, "Order.Run", { step: "access" }), true);
    assert.deepStrictEqual(asked.splice(0), ["early", "probe"]);
    assert.strictEqual(await canCallOperation(context, "Order.Run", { step: "input", input: { n: 1 } }), true);
    assert.deepStrictEqual(asked.splice(0), ["input 1"]);
    assert.strictEqual(await canCallOperation(context, "Order.Run", { input: { n: 1 } }), true);
    assert.deepStrictEqual(asked, ["early", "input 1"]);
  }

  /**
   * Open a WebSocket, send messages at once and wait for its end
   * @param messages - what is sent
   * @returns the messages received and the close code, or the HTTP status of a refused upgrade
   */
  async socket(messages: string[]): Promise<{ received: string[]; code: number }> {
    const ws = new WebSocket(`ws://127.0.0.1:${this.port}/order/echo`);
    const received: string[] = [];
    const code = await new Promise<number>((resolve, reject) => {
      ws.on("open", () => messages.forEach(message => ws.send(message)));
      ws.on("message", data => {
        received.push(String(data));
        ws.close(1000);
      });
      ws.on("close", resolve);
      ws.on("unexpected-response", (_request, response) => resolve(response.statusCode!));
      ws.on("error", reject);
    });
    return { received, code };
  }

  @test
  async aRefusedUpgradeTellsWhatItsHttpAnswerTells() {
    let refuse: (context: any) => never;
    const authorizer: OperationAuthorizer = async context => refuse(context);
    registerOperationAuthorizer(authorizer, { needsInput: false });
    this.authorizers.push(authorizer);
    /**
     * @param path - the path of a bidirectional operation, or of an HTTP route
     * @returns the status and the headers of the answer
     */
    const answer = (path: string) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        if (path !== "/order/echo") {
          const headers = { "content-type": "application/json" };
          const req = http.request({ host: "127.0.0.1", port: this.port, method: "PUT", path, headers }, res => {
            res.resume();
            resolve({ status: res.statusCode!, headers: res.headers });
          });
          req.on("error", reject);
          return req.end(BODIES.valid);
        }
        const ws = new WebSocket(`ws://127.0.0.1:${this.port}${path}`);
        ws.on("unexpected-response", (_request, res) => resolve({ status: res.statusCode!, headers: res.headers }));
        ws.on("error", reject);
      });
    /**
     * @param status - the expected status
     * @param name - a header
     * @param value - its expected value on both answers
     */
    const both = async (status: number, name: string, value: string | undefined) => {
      for (const path of ["/order/run", "/order/echo"]) {
        const { status: answered, headers } = await answer(path);
        assert.strictEqual(answered, status, path);
        assert.strictEqual(headers[name], value, path);
      }
    };
    // A ban that ends
    refuse = context => {
      context.setHeader("Retry-After", "120");
      context.setHeader("X-Reason", "ban");
      throw new WebdaError.TooManyRequests("Access temporarily blocked");
    };
    await both(429, "retry-after", "120");
    // Nothing else of the context is answered to an upgrade
    assert.strictEqual((await answer("/order/echo")).headers["x-reason"], undefined);
    // A challenge, whatever the case of its name
    refuse = context => {
      context.setHeader("www-authenticate", 'Bearer realm="app"');
      throw new WebdaError.Unauthorized("Login first");
    };
    await both(401, "www-authenticate", 'Bearer realm="app"');
    refuse = () => {
      throw new InsufficientScope("Order.Run");
    };
    await both(403, "www-authenticate", 'Bearer error="insufficient_scope", scope="Order.Run"');
    // A refusal that tells nothing more
    refuse = () => {
      throw new WebdaError.TooManyRequests("Blocked");
    };
    await both(429, "retry-after", undefined);
    // A value that would end the headers of the answer is left out
    refuse = context => {
      context.responseHeaders["Retry-After"] = "1\r\nX-Injected: 1";
      throw new WebdaError.TooManyRequests("Blocked");
    };
    assert.deepStrictEqual(
      Object.keys((await answer("/order/echo")).headers).filter(name => /retry|injected/.test(name)),
      []
    );
  }

  @test
  async webSocketRefusesBeforeTheMessages() {
    let refuse = true;
    this.authorize(async (_context, _id, _operation, { probe }) => (probe || !refuse ? true : "no"));
    // The upgrade is not accepted: no message can be sent
    for (const body of [BODIES.valid, BODIES.invalid, BODIES.malformed]) {
      assert.deepStrictEqual(await this.socket([body]), { received: [], code: 403 });
    }
    assert.deepStrictEqual(seen, { validated: [], sanitized: 0 });
    refuse = false;
    // Refused once the socket is open: the messages that arrived meanwhile are neither sanitized nor validated
    const off = useCoreEvents("Webda.BeforeOperation", async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
      throw new WebdaError.Forbidden("no");
    });
    try {
      for (const body of [BODIES.valid, BODIES.invalid]) {
        assert.deepStrictEqual(await this.socket([body]), { received: [], code: 4403 });
      }
    } finally {
      off();
    }
    assert.deepStrictEqual(seen, { validated: [], sanitized: 0 });
    assert.deepStrictEqual(await this.socket([BODIES.invalid]), { received: [], code: 4400 });
    assert.deepStrictEqual(await this.socket([BODIES.malformed]), { received: [], code: 4400 });
    assert.deepStrictEqual((await this.socket([BODIES.valid])).received, ['{"n":1}']);
  }
}
