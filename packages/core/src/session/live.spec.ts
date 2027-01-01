import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import WebSocket from "ws";
import { WebdaApplicationTest } from "../test/index.js";
import { TestApplication } from "../test/objects.js";
import { HttpServer } from "../services/httpserver.service.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { useApplication } from "../application/hooks.js";
import { registerSchema } from "../schemas/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import {
  callOperation,
  registerOperation,
  registerOperationAuthorizer,
  unregisterOperationAuthorizer
} from "../core/operations.js";
import { readMany, registerCertificateResolver, registerUserResolver, useService } from "../core/hooks.js";
import { runAsSystem, useContext } from "../contexts/execution.js";
import {
  checkModelPermission,
  checkStaticModelPermission,
  countModelWithPermissions,
  isModelActionAllowed,
  loadModelForAction,
  queryModelWithPermissions
} from "../models/permissions.js";
import { HttpContext } from "../contexts/httpcontext.js";
import { WebContext } from "../contexts/webcontext.js";
import { RevokedAccess } from "../models/revokedaccess.model.js";
import { Forbidden, SessionEnded, SessionUnverified } from "../errors/errors.js";
import { refreshSessionRoles } from "../contexts/sessionroles.js";
import { SimpleOperationContext } from "../contexts/simplecontext.js";
import {
  checkLiveSession,
  endCertifiedSessions,
  OPERATION_RENEWAL,
  setCertificateCheck,
  toSocketClose,
  watchSession,
  whileSessionLives
} from "./live.js";
import { type BearerTokenResolver, registerBearerResolver, unregisterBearerResolver } from "./manager.model.js";
import { getSessionCredential, Session, setSessionCredential } from "./session.js";

/** Longest wait of a test, far above the one second between two checks */
const PATIENCE = 15000;

const state = { streamed: 0, ended: 0, work: [] as string[], inputs: [] as string[] };

/** A model everybody may read */
class LiveDocument {
  static reads = 0;
  static canAct() {
    return true;
  }
  static ref() {
    return {
      get: async () => {
        LiveDocument.reads++;
        return new LiveDocument();
      }
    };
  }
}

class LiveFixtureService extends Service {
  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  static filterParameters(params: any) {
    return params;
  }

  /** Runs one operation for each message */
  async *connect(frames: AsyncIterable<{ frame: string }>) {
    try {
      yield { frame: "ready" };
      for await (const _ of frames) {
        await callOperation(useContext<any>(), "Live.Who");
        yield { frame: useContext<WebContext>().getCurrentUserId() ?? "anonymous" };
      }
      state.inputs.push("complete");
    } catch (err) {
      state.inputs.push(err.constructor.name);
      throw err;
    } finally {
      state.ended++;
    }
  }

  /** The operation started on an open connection */
  async who() {}

  /** Sends nothing after its first chunk, but goes on calling an operation and reading a model as its caller */
  async *work() {
    yield { frame: "ready" };
    const context = useContext<any>();
    const attempt = (run: () => Promise<any>) =>
      run().then(
        () => "accepted",
        error => error.message
      );
    const { work } = state;
    while (state.work === work) {
      work.push(await attempt(() => callOperation(context, "Live.Who")));
      work.push(await attempt(() => loadModelForAction(LiveDocument, "one", context, "get")));
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  /** Sends nothing after its first chunk */
  async *quiet() {
    yield { frame: "ready" };
    await new Promise(() => {});
  }

  /** Streams until its client leaves */
  async *ticks() {
    try {
      for (;;) {
        state.streamed++;
        yield { user: useContext<WebContext>().getCurrentUserId() };
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    } finally {
      state.ended++;
    }
  }
}

/**
 * @param check - condition
 */
async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + PATIENCE;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise(r => setTimeout(r, 20));
  }
}

/**
 * Give up on a connection that stays open
 * @param promise - its end
 * @returns its end
 */
async function ends<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("the connection is still open")), PATIENCE);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

@suite
class LiveConnectionTest extends WebdaApplicationTest {
  port: number;
  users = 0;

  getTestConfiguration(): any {
    return {
      services: {
        Live: { type: "Webda/LiveFixtureService" },
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        RESTService: { type: "Webda/RESTOperationsTransport" }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/LiveFixtureService", LiveFixtureService);
    app.addModda("Webda/HttpServer", HttpServer);
  }

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    const parameters: any = useService("SessionManager").getParameters();
    parameters.connectionCheckInterval = 1;
    useService("TokenService").getParameters().revocationCacheTtl = 1;
  }

  /**
   * Start the server once
   * @returns its address
   */
  async url(): Promise<string> {
    if (!this.port) {
      const frame = {
        type: "object",
        properties: { frame: { type: "string" } },
        required: ["frame"],
        "x-webda-stream": true
      };
      useApplication().getSchemas()["Live.Frame"] = <any>frame;
      try {
        registerSchema("Live.Frame", <any>frame);
      } catch {
        // registered by a previous test
      }
      registerOperation("Live.Who", { service: "Live", method: "who", input: "void", output: "void" });
      registerOperation("Live.Connect", {
        service: "Live",
        method: "connect",
        input: "Live.Frame",
        output: "Live.Frame"
      });
      registerOperation("Live.Ticks", {
        service: "Live",
        method: "ticks",
        input: "void",
        output: "void",
        streaming: "server",
        rest: { method: "get", path: "live/ticks" }
      } as any);
      const streams = ["Live.Connect", "Live.Ticks"];
      for (const method of ["work", "quiet"]) {
        for (const transport of ["http", "socket"]) {
          const id = `Live.${method === "work" ? "Work" : "Quiet"}${transport === "http" ? "" : "Socket"}`;
          streams.push(id);
          registerOperation(id, {
            service: "Live",
            method,
            input: transport === "http" ? "void" : "Live.Frame",
            output: transport === "http" ? "void" : "Live.Frame",
            ...(method === "quiet" ? { permission: "roles CONTAINS 'admin'" } : {}),
            ...(transport === "http" ? { streaming: "server", rest: { method: "get", path: `live/${method}` } } : {})
          } as any);
        }
      }
      const operations = useInstanceStorage().operations;
      (useService("RESTService" as any) as any).exposeServiceOperations(
        Object.fromEntries(streams.map(id => [id, operations[id]]))
      );
      const http = useService("HttpServer" as any) as any;
      await http.start("127.0.0.1", 0);
      await until(() => http.server?.listening);
      this.port = http.server.address().port;
    }
    return `127.0.0.1:${this.port}`;
  }

  /**
   * Log a new user in
   * @param credential - what its requests carry
   * @returns the user, its session and the headers of its requests
   */
  async login(credential: "cookie" | "bearer"): Promise<{ user: string; session: Session; headers: any }> {
    const user = `live-${credential}-${Date.now()}-${++this.users}`;
    if (credential === "bearer") {
      const session = new Session();
      session.login(user, `${user}@webda.io:email`);
      const { accessToken } = await useService("TokenService").issue(session);
      return { user, session, headers: { authorization: `Bearer ${accessToken}` } };
    }
    const context = new WebContext(new HttpContext("127.0.0.1", "GET", "/"));
    const manager = useService("SessionManager");
    const session = await manager.load(context);
    session.login(user, `${user}@webda.io:email`);
    await manager.save(context, session);
    return { user, session, headers: { cookie: `webda=${context.getResponseCookies()["webda"].value}` } };
  }

  /**
   * Revoke like another instance does: only the store knows
   * @param key - denylist key
   */
  async revokeElsewhere(key: string) {
    await RevokedAccess.create({ key, notBefore: Date.now() + 1, expiresAt: Date.now() + 3600000 } as any);
  }

  /**
   * Open a WebSocket on the bidirectional operation
   * @param headers - headers of the upgrade
   * @returns the socket, what it received and its end
   */
  async open(headers: any) {
    const ws = new WebSocket(`ws://${await this.url()}/live/connect`, { headers });
    const messages: string[] = [];
    ws.on("message", data => messages.push(JSON.parse(String(data)).frame));
    const closed = new Promise<{ code: number; reason: string }>(resolve =>
      ws.on("close", (code, reason) => resolve({ code, reason: String(reason) }))
    );
    await until(() => messages.length === 1);
    return { ws, messages, closed };
  }

  /**
   * Read the server stream to its end
   * @param headers - headers of the request
   * @param started - called with the first chunk
   * @returns the whole body
   */
  async stream(headers: any, started: () => Promise<void>): Promise<string> {
    const controller = new AbortController();
    try {
      const response = await fetch(`http://${await this.url()}/live/ticks`, { headers, signal: controller.signal });
      assert.strictEqual(response.status, 200);
      let body = "";
      const read = async () => {
        for await (const chunk of response.body as any) {
          if (!body) await started();
          body += Buffer.from(chunk).toString();
        }
        return body;
      };
      return await ends(read());
    } finally {
      controller.abort();
    }
  }

  /**
   * Open a stream that sends one chunk
   * @param transport - how
   * @param operation - "work" or "quiet"
   * @param headers - headers of the request
   * @returns its end, and a function that leaves
   */
  async start(
    transport: string,
    operation: string,
    headers: any
  ): Promise<{ over: Promise<string>; leave: () => void }> {
    if (transport === "WebSocket") {
      const ws = new WebSocket(`ws://${await this.url()}/live/${operation}socket`, { headers });
      const over = new Promise<string>(resolve =>
        ws.on("close", (code, reason) => resolve(JSON.stringify({ message: String(reason), code: code - 4000 })))
      );
      await new Promise<void>((resolve, reject) => {
        ws.once("message", () => resolve());
        void over.then(reject);
      });
      return { over, leave: () => ws.terminate() };
    }
    const controller = new AbortController();
    const response = await fetch(`http://${await this.url()}/live/${operation}`, {
      headers: { ...headers, accept: transport },
      signal: controller.signal
    });
    assert.strictEqual(response.status, 200);
    const reader = response.body.getReader();
    await reader.read();
    const read = async () => {
      let body = "";
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        body += Buffer.from(chunk.value).toString();
      }
      return body;
    };
    const over = read();
    over.catch(() => undefined);
    return { over, leave: () => controller.abort() };
  }

  @test({ timeout: 90000 })
  async whatStillRunsIsRefusedOnceTheSessionIsOver() {
    for (const transport of ["WebSocket", "text/event-stream", "application/x-ndjson"]) {
      for (const first of ["the session", "the client"]) {
        const { user, headers } = await this.login("bearer");
        state.work = [];
        try {
          const { over, leave } = await this.start(transport, "work", headers);
          await until(() => state.work.length > 4);
          assert.ok(state.work.every(result => result === "accepted"));
          if (first === "the client") {
            leave();
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          await this.revokeElsewhere(`user:${user}`);
          if (first === "the session") {
            assert.ok((await ends(over)).includes("Session ended"));
          }
          await until(() => state.work.at(-1) === "Session ended");
          state.work.length = 0;
          const { reads } = LiveDocument;
          await until(() => state.work.length > 20);
          assert.deepStrictEqual([...new Set(state.work)], ["Session ended"], `${transport}, ${first} first`);
          assert.strictEqual(LiveDocument.reads, reads, "nothing is read");
        } finally {
          state.work = [];
        }
      }
    }
  }

  @test({ timeout: 90000 })
  async aStreamThatOnlySendsFollowsTheRightsOfItsUser() {
    const users = new Map<string, string[]>();
    registerUserResolver({
      resolve: async id => {
        const roles = users.get(id);
        return roles && ({ getRoles: () => roles } as any);
      }
    });
    try {
      const open: Promise<void>[] = [];
      for (const transport of ["WebSocket", "text/event-stream", "application/x-ndjson"]) {
        for (const credential of ["cookie", "bearer"] as const) {
          for (const change of ["role", "user"]) {
            const { user, headers } = await this.login(credential);
            users.set(user, ["admin"]);
            const { over } = await this.start(transport, "quiet", headers);
            if (change === "role") {
              users.set(user, ["member"]);
            } else {
              users.delete(user);
            }
            const expected =
              change === "role"
                ? `"message":"Live.Quiet${transport === "WebSocket" ? "Socket" : ""} PermissionDenied","code":403`
                : '"message":"Session ended","code":401';
            open.push(
              ends(over).then(end => assert.ok(end.includes(expected), `${transport} ${credential} ${change}: ${end}`))
            );
          }
        }
      }
      await Promise.all(open);
    } finally {
      registerUserResolver(undefined);
    }
  }

  @test
  async aUserDeletedWhileItsStreamIsCheckedEndsTheSession() {
    const users = new Map<string, string[]>();
    registerUserResolver({
      resolve: async id => {
        const roles = users.get(id);
        return roles && ({ getRoles: () => roles } as any);
      }
    });
    const manager: any = useService("SessionManager");
    const now = Date.now;
    try {
      for (const transport of ["WebSocket", "application/x-ndjson"]) {
        const { user, headers } = await this.login("bearer");
        users.set(user, ["admin"]);
        const { over } = await this.start(transport, "quiet", headers);
        users.delete(user);
        // A round checks the session, then asks the rights again, which checks the session before it reads the roles:
        // the read of the user that the session is checked with gets too old between these two
        let asked = 0;
        manager.isActive = async (...args: any[]) => {
          const active = await Object.getPrototypeOf(manager).isActive.apply(manager, args);
          if (++asked === 2) {
            const at = now() + 10000;
            Date.now = () => at;
          }
          return active;
        };
        const end = await ends(over);
        Date.now = now;
        assert.ok(end.includes('"message":"Session ended","code":401'), `${transport}: ${end}`);
      }
    } finally {
      Date.now = now;
      delete manager.isActive;
      registerUserResolver(undefined);
    }
  }

  @test
  async aConnectionThatCannotBeCheckedIsToldToComeBackLater() {
    const parameters: any = useService("SessionManager").getParameters();
    const tokens: any = useService("TokenService");
    const socket = await this.login("bearer");
    const { closed } = await this.open(socket.headers);
    parameters.connectionGrace = 0;
    tokens.lookupRevoked = async () => {
      throw new Error("store is down");
    };
    try {
      assert.deepStrictEqual(await ends(closed), { code: 1013, reason: "Session cannot be verified" });
      delete tokens.lookupRevoked;
      const stream = await this.login("bearer");
      const body = await this.stream({ ...stream.headers, accept: "text/event-stream" }, async () => {
        tokens.lookupRevoked = async () => {
          throw new Error("store is down");
        };
      });
      assert.ok(body.endsWith('data: {"message":"Session cannot be verified","code":503}\n\n'), body.slice(-200));
    } finally {
      parameters.connectionGrace = 300;
      delete tokens.lookupRevoked;
    }
  }

  @test
  async anOperationOnAnOpenSocketSeesARevokedCookie() {
    const { user, session, headers } = await this.login("cookie");
    const { ws, messages, closed } = await this.open(headers);
    ws.send(JSON.stringify({ frame: "who" }));
    await until(() => messages.length === 2);
    assert.strictEqual(messages[1], user);
    // The logout of this instance: seen by the next operation, before any periodic check
    (useService("SessionManager").getParameters() as any).connectionCheckInterval = 3600;
    await useService("TokenService").revokeSession(session.sid, 3600);
    ws.send(JSON.stringify({ frame: "who" }));
    assert.deepStrictEqual(await ends(closed), { code: 4401, reason: "Session ended" });
    assert.strictEqual(messages.length, 2);
  }

  @test
  async anIdleSocketEndsWithItsCookieSession() {
    const { session, headers } = await this.login("cookie");
    const { closed } = await this.open(headers);
    const { ended } = state;
    state.inputs = [];
    await this.revokeElsewhere(`sid:${session.sid}`);
    assert.deepStrictEqual(await ends(closed), { code: 4401, reason: "Session ended" });
    await until(() => state.ended > ended);
    // What was received is not taken for the whole input
    assert.deepStrictEqual(state.inputs, ["OperationCancelledError"]);
  }

  @test
  async anIdleSocketEndsWithItsRevokedUser() {
    const { user, headers } = await this.login("bearer");
    const { closed } = await this.open(headers);
    await this.revokeElsewhere(`user:${user}`);
    assert.strictEqual((await ends(closed)).code, 4401);
  }

  @test
  async anIdleSocketEndsWithItsAccessToken() {
    const tokens = useService("TokenService").getParameters();
    const { accessTtl } = tokens;
    tokens.accessTtl = 3;
    try {
      const { headers } = await this.login("bearer");
      (useService("SessionManager").getParameters() as any).connectionCheckInterval = 3600;
      const { closed } = await this.open(headers);
      assert.strictEqual((await ends(closed)).code, 4401);
    } finally {
      tokens.accessTtl = accessTtl;
    }
  }

  @test({ timeout: 90000 })
  async aStreamedResponseEndsWithItsSession() {
    for (const credential of ["cookie", "bearer"] as const) {
      for (const accept of ["text/event-stream", "application/x-ndjson"]) {
        const { user, headers } = await this.login(credential);
        const body = await this.stream({ ...headers, accept }, () => this.revokeElsewhere(`user:${user}`));
        assert.ok(body.includes(user));
        const error = '{"message":"Session ended","code":401}';
        assert.ok(
          body.endsWith(accept.includes("event") ? `event: error\ndata: ${error}\n\n` : `{"error":${error}}\n`),
          body.slice(-200)
        );
        // The operation is stopped too
        const { streamed } = state;
        await new Promise(resolve => setTimeout(resolve, 1000));
        assert.ok(state.streamed - streamed <= 1);
      }
    }
  }
}

/** What a connection sees, without a server and with a clock moved by hand */
@suite
class LiveSessionTest extends WebdaApplicationTest {
  restoreClock?: () => void;
  users = 0;
  stops: (() => void)[] = [];

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    const parameters: any = useService("SessionManager").getParameters();
    parameters.connectionCheckInterval = 3600;
    parameters.connectionGrace = 300;
    useService("TokenService").getParameters().revocationCacheTtl = 10;
  }

  /** @override */
  async afterEach() {
    this.stops.splice(0).forEach(stop => stop());
    this.restoreClock?.();
    this.restoreClock = undefined;
    delete (useService("TokenService") as any).lookupRevoked;
    (useService("SessionManager") as any).sessionModel = undefined;
    registerUserResolver(undefined);
    registerCertificateResolver(undefined);
    await super.afterEach();
  }

  /**
   * Move the clock forward until the end of the test
   * @param ms - milliseconds
   */
  elapse(ms: number) {
    const current = Date.now;
    const before = this.restoreClock;
    this.restoreClock = before ?? (() => (Date.now = current));
    Date.now = () => current() + ms;
  }

  /**
   * Open a connection
   * @param headers - headers of its request
   * @param certificate - client certificate of its request
   * @returns its session, its context, and the errors its end was reported with
   */
  async connect(headers: any = {}, certificate?: any) {
    const http = new HttpContext("test.webda.io", "GET", "/", "http", 80, headers);
    if (certificate) http.setClientCertificate(certificate);
    const context = new WebContext(http);
    const session = (await useService("SessionManager").load(context)).getProxy();
    context.setSession(session);
    const errors: any[] = [];
    this.stops.push(watchSession(context, error => errors.push(error)));
    return { context, session, errors };
  }

  /**
   * @returns a new user and the header of its requests
   */
  async bearer() {
    const session = new Session();
    const user = `unit-${Date.now()}-${++this.users}`;
    session.login(user, `${user}:email`);
    const { accessToken } = await useService("TokenService").issue(session);
    return { user, headers: { authorization: `Bearer ${accessToken}` } };
  }

  /**
   * @returns a new user and the cookie of its requests
   */
  async cookie() {
    const context = new WebContext(new HttpContext("test.webda.io", "GET", "/"));
    const manager = useService("SessionManager");
    const session = await manager.load(context);
    const user = `unit-${Date.now()}-${++this.users}`;
    session.login(user, `${user}:email`);
    await manager.save(context, session);
    const { name } = (manager as any).getParameters().cookie;
    return { user, session, headers: { cookie: `${name}=${context.getResponseCookies()[name].value}` } };
  }

  @test
  async theStoreIsNotReadForEachOperation() {
    let passwords = 0;
    registerUserResolver({
      resolve: async () => {
        passwords++;
        return {} as any;
      }
    });
    const { headers } = await this.bearer();
    const { context } = await this.connect(headers);
    const ref = RevokedAccess.ref;
    let lookups = 0;
    (RevokedAccess as any).ref = function countedRef(...args: any[]) {
      lookups++;
      return (ref as any).apply(this, args);
    };
    passwords = 0;
    try {
      for (let i = 0; i < 1000; i++) await checkLiveSession(context);
      assert.strictEqual(lookups, 0, "read by the request that opened the connection");
      assert.strictEqual(passwords, 1);
      this.elapse(11000);
      await Promise.all(Array.from({ length: 1000 }, () => checkLiveSession(context)));
      assert.strictEqual(lookups, 2);
      assert.strictEqual(passwords, 2);
    } finally {
      RevokedAccess.ref = ref;
    }
  }

  @test
  async aStoreThatDoesNotAnswerIsToleratedForAWhile() {
    const tokens: any = useService("TokenService");
    const { headers } = await this.bearer();
    const { context, errors } = await this.connect(headers);
    let tries = 0;
    let answer = () => Promise.reject(new Error("store is down"));
    tokens.lookupRevoked = () => {
      tries++;
      return answer();
    };
    for (let i = 0; i < 100; i++) await checkLiveSession(context);
    assert.strictEqual(tries, 1, "not tried by each operation");
    this.elapse(200000);
    await checkLiveSession(context);
    assert.strictEqual(tries, 2);
    // It answers again: the grace starts over
    this.elapse(6000);
    answer = async () => undefined;
    await checkLiveSession(context);
    answer = () => Promise.reject(new Error("store is down"));
    this.elapse(200000);
    await checkLiveSession(context);
    this.elapse(200000);
    await checkLiveSession(context);
    assert.deepStrictEqual(errors, []);
    this.elapse(110000);
    await assert.rejects(checkLiveSession(context), SessionUnverified);
    await assert.rejects(checkLiveSession(context), SessionUnverified);
    assert.strictEqual(errors.length, 1);
    assert.deepStrictEqual(toSocketClose(errors[0]), { code: 1013, reason: "Session cannot be verified" });
  }

  @test
  async aFailedCheckIsTriedAgainWithoutAnyOperation() {
    const parameters: any = useService("SessionManager").getParameters();
    // A session manager that does not define them
    delete parameters.connectionCheckInterval;
    delete parameters.connectionGrace;
    const { headers } = await this.bearer();
    const unset = await this.connect(headers);
    (useService("TokenService") as any).lookupRevoked = () => Promise.reject(new Error("store is down"));
    await checkLiveSession(unset.context);
    this.elapse(299000);
    await checkLiveSession(unset.context);
    this.elapse(6000);
    await assert.rejects(checkLiveSession(unset.context), SessionUnverified);

    parameters.connectionCheckInterval = 1;
    let tries = 0;
    delete (useService("TokenService") as any).lookupRevoked;
    const { errors } = await this.connect(headers);
    (useService("TokenService") as any).lookupRevoked = async () => {
      if (++tries === 1) throw new Error("store is down");
    };
    await until(() => tries > 2);
    assert.deepStrictEqual(errors, []);
  }

  @test
  async aStoreThatHangsDoesNotHoldTheOperations() {
    const { headers } = await this.bearer();
    const { context, errors } = await this.connect(headers);
    (useService("TokenService") as any).lookupRevoked = () => new Promise(() => {});
    const started = performance.now();
    await Promise.all([checkLiveSession(context), checkLiveSession(context)]);
    assert.ok(performance.now() - started < 9000);
    assert.deepStrictEqual(errors, []);
  }

  @test
  async aPasswordChangeEndsTheConnections() {
    let changedAt: number;
    let failing = false;
    registerUserResolver({
      resolve: async () => {
        if (failing) throw new Error("store is down");
        return { password: { changedAt } } as any;
      }
    });
    for (const credential of [await this.bearer(), await this.cookie()]) {
      changedAt = undefined;
      const { context, errors } = await this.connect(credential.headers);
      await checkLiveSession(context);
      this.elapse(11000);
      failing = true;
      await checkLiveSession(context);
      failing = false;
      this.elapse(6000);
      await checkLiveSession(context);
      changedAt = Date.now();
      this.elapse(11000);
      // Where the operations read the roles again
      await assert.rejects(refreshSessionRoles(context), SessionEnded);
      assert.strictEqual(errors.length, 1);
    }
  }

  @test
  async aConnectionFollowsTheRecordOfItsSession() {
    const manager: any = useService("SessionManager");
    const records = new Map<string, any>();
    const repository = {
      exists: async (uuid: string) => records.has(uuid),
      get: async (uuid: string) => records.get(uuid),
      create: async (data: any) => records.set(data.uuid, JSON.parse(JSON.stringify(data))),
      update: async (data: any) => records.set(data.uuid, JSON.parse(JSON.stringify(data)))
    };
    manager.sessionModel = repository;
    const { user, session, headers } = await this.cookie();
    const record = () => records.get(session.uuid);
    Object.assign(record().session, { cart: 1, theme: "dark", basket: { count: 1 } });
    const { context, session: live, errors } = await this.connect(headers);
    live["mine"] = true;
    live["basket"].count = 5;
    records.set(session.uuid, {
      ...record(),
      session: { ...record().session, cart: 2, theme: undefined, provider: "other", basket: { count: 1 } }
    });
    this.elapse(11000);
    await checkLiveSession(context);
    assert.strictEqual(live["cart"], 2);
    assert.ok(!("theme" in live));
    assert.strictEqual(live.provider, "other");
    assert.strictEqual(live["mine"], true);
    assert.strictEqual(live["basket"].count, 5, "changed on the connection only");

    // A connection that logged out keeps its own session
    live.logout();
    records.set(session.uuid, { ...record(), session: { ...record().session, cart: 3 } });
    this.elapse(11000);
    await checkLiveSession(context);
    assert.strictEqual(live.userId, undefined);
    assert.strictEqual(live["cart"], 2);

    const other = await this.connect(headers);
    records.set(session.uuid, { ...record(), session: { ...record().session, userId: "someone" } });
    this.elapse(11000);
    await assert.rejects(checkLiveSession(other.context), SessionEnded);
    records.delete(session.uuid);
    await assert.rejects(checkLiveSession(context), SessionEnded);
    assert.strictEqual(errors.length, 1);
    assert.ok(user);
  }

  @test
  async aSessionWithoutLoginTimeEndsToo() {
    const manager: any = useService("SessionManager");
    const { maxLifetime } = manager.getParameters();
    // Authenticated without Session.login
    const context = new WebContext(new HttpContext("test.webda.io", "GET", "/"));
    const session = await manager.load(context);
    const user = `unit-${Date.now()}-${++this.users}`;
    Object.assign(session, { userId: user, identUsed: `${user}:email` });
    await manager.save(context, session);
    assert.strictEqual(session.authAt, undefined);
    const { name } = manager.getParameters().cookie;
    const headers = { cookie: `${name}=${context.getResponseCookies()[name].value}` };
    let changedAt: number;
    registerUserResolver({ resolve: async () => ({ password: { changedAt } }) as any });
    const changed = await this.connect(headers);
    await checkLiveSession(changed.context);
    changedAt = Date.now() + 1;
    this.elapse(11000);
    await assert.rejects(checkLiveSession(changed.context), SessionEnded);

    changedAt = undefined;
    // The user read is reused for a few seconds
    this.elapse(11000);
    manager.getParameters().maxLifetime = 60;
    try {
      const { context: long } = await this.connect(headers);
      await checkLiveSession(long);
      this.elapse(61000);
      await assert.rejects(checkLiveSession(long), SessionEnded);
    } finally {
      manager.getParameters().maxLifetime = maxLifetime;
    }
  }

  @test
  async aConnectionEndsWithItsLongestLifetime() {
    const manager: any = useService("SessionManager");
    const { maxLifetime } = manager.getParameters();
    const { headers } = await this.cookie();
    manager.getParameters().maxLifetime = 60;
    try {
      const { context } = await this.connect(headers);
      await checkLiveSession(context);
      this.elapse(61000);
      await assert.rejects(checkLiveSession(context), SessionEnded);
    } finally {
      manager.getParameters().maxLifetime = maxLifetime;
    }
  }

  @test
  async otherCredentialsAreAskedAgain() {
    let user: string | undefined = "alice";
    const resolver: BearerTokenResolver = {
      resolveBearer: async token => {
        if (!token.startsWith("opaque")) return undefined;
        if (!user) return undefined;
        const session = new Session();
        session.login(user, user);
        if (token === "opaque-own") {
          setSessionCredential(session, { userId: user, expiresAt: Date.now() + 1000, isActive: async () => true });
        }
        return session;
      }
    };
    registerBearerResolver(resolver);
    try {
      const { context } = await this.connect({ authorization: "Bearer opaque" });
      const own = await this.connect({ authorization: "Bearer opaque-own" });
      this.elapse(11000);
      await checkLiveSession(context);
      await assert.rejects(checkLiveSession(own.context), SessionEnded, "the resolver knows better");
      user = undefined;
      await checkLiveSession(context);
      this.elapse(11000);
      await assert.rejects(checkLiveSession(context), SessionEnded);
    } finally {
      unregisterBearerResolver(resolver);
    }

    let known = true;
    registerCertificateResolver({
      resolveCertificate: async () => (known ? { userId: "alice", identId: "fp:certificate" } : undefined)
    });
    const certificate = { verified: true, subject: { CN: "alice" }, validTo: new Date(Date.now() + 3600000) };
    const connected = await this.connect({}, certificate);
    assert.strictEqual(connected.session.provider, "certificate");
    this.elapse(11000);
    await checkLiveSession(connected.context);
    known = false;
    this.elapse(11000);
    await assert.rejects(checkLiveSession(connected.context), SessionEnded);
    known = true;
    const expiring = await this.connect({}, certificate);
    this.elapse(3600000);
    await assert.rejects(checkLiveSession(expiring.context), SessionEnded);
  }

  @test
  async tokensOfAResolverEndAtTheirExpiry() {
    const part = (value: any) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const token = (claims: any) => `${part({ alg: "none", typ: "JWT" })}.${part(claims)}.x`;
    const resolver: BearerTokenResolver = {
      resolveBearer: async () => {
        const session = new Session();
        session.login("carol", "carol");
        return session;
      }
    };
    registerBearerResolver(resolver);
    try {
      const exp = Math.floor(Date.now() / 1000) + 60;
      const expiring = await this.connect({ authorization: `Bearer ${token({ exp })}` });
      const endless = await this.connect({ authorization: `Bearer ${token({})}` });
      assert.strictEqual(getSessionCredential(expiring.session).expiresAt, exp * 1000);
      this.elapse(61000);
      await assert.rejects(checkLiveSession(expiring.context), SessionEnded);
      await checkLiveSession(endless.context);
    } finally {
      unregisterBearerResolver(resolver);
    }
  }

  @test
  async aLoginOnTheConnectionIsCheckedToo() {
    const { context, session, errors } = await this.connect();
    await checkLiveSession(context);
    const user = `unit-local-${Date.now()}`;
    session.login(user, user);
    await checkLiveSession(context);
    this.elapse(1000);
    await useService("TokenService").revokeUser(user);
    await assert.rejects(checkLiveSession(context), SessionEnded);
    assert.strictEqual(errors.length, 1);

    // Without login time, there is no password to compare with
    const undated = await this.connect();
    undated.session.userId = `${user}-undated`;
    await checkLiveSession(undated.context);
  }

  @test
  async watchersAreIndependent() {
    const { user, headers } = await this.bearer();
    const { context, errors } = await this.connect(headers);
    const others: any[] = [];
    this.stops.push(
      watchSession(context, () => {
        throw new Error("already closed");
      })
    );
    const stop = watchSession(context, error => others.push(error));
    stop();
    this.elapse(1000);
    await useService("TokenService").revokeUser(user);
    await assert.rejects(checkLiveSession(context), SessionEnded);
    assert.strictEqual(errors.length, 1);
    assert.deepStrictEqual(others, []);
    assert.deepStrictEqual(toSocketClose(errors[0]), { code: 4401, reason: "Session ended" });
    // What still runs once the connection is closed is refused, and so is a new watch
    this.stops.splice(0).forEach(done => done());
    await assert.rejects(checkLiveSession(context), SessionEnded);
    const late: any[] = [];
    watchSession(context, error => late.push(error))();
    assert.deepStrictEqual(late, errors);
    // A context without session is not concerned
    watchSession({ getSession: () => undefined }, () => assert.fail("nothing to end"))();
    await checkLiveSession(new SimpleOperationContext());
  }

  @test
  async aSessionThatCouldNotBeCheckedIsCheckedByTheNextConnection() {
    const parameters: any = useService("SessionManager").getParameters();
    const tokens: any = useService("TokenService");
    const { headers } = await this.bearer();
    const { context, errors } = await this.connect(headers);
    parameters.connectionGrace = 0;
    tokens.lookupRevoked = () => Promise.reject(new Error("store is down"));
    await assert.rejects(checkLiveSession(context), SessionUnverified);
    assert.strictEqual(errors.length, 1);
    parameters.connectionGrace = 300;
    // Still down: there is no grace left
    const again: any[] = [];
    this.stops.push(watchSession(context, error => again.push(error)));
    await assert.rejects(checkLiveSession(context), SessionUnverified);
    assert.strictEqual(again.length, 1);
    delete tokens.lookupRevoked;
    this.stops.push(watchSession(context, error => again.push(error)));
    await checkLiveSession(context);
    assert.strictEqual(again.length, 1);
  }

  @test
  async theCertificatesToCheckAgainEndTheirConnections() {
    const [first, second] = [{ subject: {} }, { subject: {} }] as any[];
    const [former, current] = [{ outdated: false }, { outdated: false }];
    setCertificateCheck(first, former);
    setCertificateCheck(second, current);
    const { headers } = await this.bearer();
    const [a, b, plain] = [
      await this.connect(headers, first),
      await this.connect(headers, second),
      await this.connect(headers)
    ];
    endCertifiedSessions(former);
    assert.deepStrictEqual(
      [a, b, plain].map(({ errors }) => errors.length),
      [1, 0, 0]
    );
    assert.ok(a.errors[0] instanceof SessionEnded);
    // What still runs for this connection is refused too
    await assert.rejects(checkLiveSession(a.context), SessionEnded);
    await checkLiveSession(b.context);
    // So is a request accepted before, that starts to watch its session after
    const late = await this.connect(headers, first);
    assert.deepStrictEqual(
      late.errors.map(err => err.constructor),
      [SessionEnded]
    );
    await assert.rejects(checkLiveSession(late.context), SessionEnded);
    // What still runs once the connection is closed is refused, without being told again
    this.stops.splice(0).forEach(stop => stop());
    endCertifiedSessions(current);
    assert.strictEqual(b.errors.length, 0);
    await assert.rejects(checkLiveSession(b.context), SessionEnded);
  }

  @test
  async theModelsRefuseASessionThatIsOver() {
    const { user, headers } = await this.bearer();
    const { context } = await this.connect(headers);
    const document = new LiveDocument();
    await checkModelPermission(document, context, "get", LiveDocument);
    await checkStaticModelPermission(LiveDocument, context, "list");
    assert.strictEqual(await isModelActionAllowed(document, context, "get", LiveDocument), true);
    this.elapse(1000);
    await useService("TokenService").revokeUser(user);
    await assert.rejects(checkModelPermission(document, context, "get", LiveDocument), SessionEnded);
    await assert.rejects(checkStaticModelPermission(LiveDocument, context, "list"), SessionEnded);
    await assert.rejects(loadModelForAction(LiveDocument, "one", context, "get"), SessionEnded);
    await assert.rejects(queryModelWithPermissions(LiveDocument, "", context), SessionEnded);
    await assert.rejects(countModelWithPermissions(LiveDocument, "", context), SessionEnded);
    assert.strictEqual(await isModelActionAllowed(document, context, "get", LiveDocument), false);
    // What the application does as itself goes on
    await runAsSystem(async () => checkModelPermission(document, useContext<any>(), "get", LiveDocument));
  }

  /**
   * Count what the checks ask the stores
   * @param run - runs the checks
   * @returns the size of each group read, by store, and the number of single reads
   */
  async countReads(run: () => Promise<void>) {
    const denylist: any = RevokedAccess.getRepository();
    const { ref } = RevokedAccess;
    const reads = { denylist: [] as number[], users: [] as number[], single: 0 };
    const getMany = denylist.getMany;
    denylist.getMany = (keys: string[]) => {
      reads.denylist.push(keys.length);
      return getMany.call(denylist, keys);
    };
    (RevokedAccess as any).ref = function countedRef(...args: any[]) {
      reads.single++;
      return (ref as any).apply(this, args);
    };
    registerUserResolver({
      resolve: async () => {
        reads.single++;
        return {} as any;
      },
      resolveMany: async ids => {
        reads.users.push(ids.length);
        return ids.map(() => ({}) as any);
      }
    });
    try {
      await run();
    } finally {
      delete denylist.getMany;
      RevokedAccess.ref = ref;
      registerUserResolver(undefined);
    }
    return reads;
  }

  @test
  async theConnectionsOfAUserAreCheckedTogether() {
    const parameters: any = useService("SessionManager").getParameters();
    const first = await this.bearer();
    const second = await this.cookie();
    const contexts: any[] = [];
    // More than a second between the first and the last: they still share the same one
    parameters.connectionCheckInterval = 2;
    for (let i = 0; i < 5; i++) {
      contexts.push(await this.connect(first.headers), await this.connect(second.headers));
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    this.elapse(11000);
    const manager: any = useService("SessionManager");
    // Ten checks may be two rounds of the same user: after the clock moved by an odd number of seconds, its next
    // round comes one second later, when the first one of the other user is due
    const checked = new Set<any>();
    const { isActive } = manager;
    manager.isActive = async (...args: any[]) => {
      checked.add(args[0]);
      return isActive.apply(manager, args);
    };
    try {
      const reads = await this.countReads(() => until(() => checked.size >= 10));
      assert.strictEqual(reads.single, 0);
      // The user of the token, then the identifier and the user of the cookie, whatever the order
      assert.strictEqual(
        reads.denylist.reduce((total, size) => total + size, 0),
        (await this.familyOf(first.headers)) + 3
      );
      assert.ok(reads.denylist.length <= 2);
      assert.strictEqual(
        reads.users.reduce((total, size) => total + size, 0),
        2
      );
    } finally {
      delete manager.isActive;
    }
  }

  /**
   * @param headers - headers of a request with an access token
   * @returns 1 when the token has a refresh family, 0 otherwise
   */
  async familyOf(headers: any): Promise<number> {
    const claims = await useService("TokenService").verifyAccess(headers.authorization.substring(7));
    return claims.fam ? 1 : 0;
  }

  @test
  async theStoresAreReadTogetherWhenTheyCan() {
    const manager: any = useService("SessionManager");
    const prepare = async (credentials: any[]) => void (await Promise.all(manager.prepareChecks(credentials)));
    const tokens = useService("TokenService");
    const { user, headers } = await this.cookie();
    const { session } = await this.connect(headers);
    const credential = getSessionCredential(session);
    assert.strictEqual(credential.reads.userId, user);
    this.elapse(11000);
    // Known for a while, whatever asked
    let reads = await this.countReads(async () => {
      await prepare([credential, credential, { isActive: async () => true }]);
      await prepare([credential]);
      assert.ok(await credential.isActive());
    });
    assert.deepStrictEqual(reads, { denylist: [2], users: [1], single: 0 });
    // Without any cache, there is nothing to prepare
    tokens.getParameters().revocationCacheTtl = 0;
    this.elapse(11000);
    reads = await this.countReads(() => prepare([credential]));
    assert.deepStrictEqual(reads.denylist, []);
    tokens.getParameters().revocationCacheTtl = 10;

    // What was read says that the session is over
    await this.revokeKey(`user:${user}`);
    this.elapse(11000);
    await prepare([credential]);
    assert.strictEqual(await credential.isActive(), false);

    // A revocation made by this instance while the group is read
    const denylist: any = RevokedAccess.getRepository();
    const getMany = denylist.getMany;
    denylist.getMany = async (keys: string[]) => {
      await tokens.revokeUser("meanwhile");
      return keys.map(() => undefined);
    };
    try {
      await Promise.all(tokens.readRevocations([{ userId: "meanwhile" }, { sid: "anonymous" }]));
    } finally {
      denylist.getMany = getMany;
    }
    const revoked = Object.assign(new Session(), { userId: "meanwhile", authAt: Date.now() - 1000 });
    assert.ok(await tokens.isSessionRevoked(revoked));

    // A resolver that only reads one user, and a repository that only reads one object
    registerUserResolver({ resolve: async () => undefined });
    await prepare([credential]);
    const repository = { exists: async (key: string) => key === "a", get: async (key: string) => ({ key }) };
    assert.deepStrictEqual(await readMany(repository, ["a", "b"]), [{ key: "a" }, undefined]);
  }

  /**
   * Revoke like another instance does
   * @param key - denylist key
   */
  async revokeKey(key: string) {
    await RevokedAccess.create({ key, notBefore: Date.now() + 60000, expiresAt: Date.now() + 3600000 } as any);
  }

  @test
  async theRecordsOfTheSessionsAreReadTogether() {
    const manager: any = useService("SessionManager");
    const prepare = async (credentials: any[]) => void (await Promise.all(manager.prepareChecks(credentials)));
    const records = new Map<string, any>();
    let single = 0;
    const groups: string[][] = [];
    manager.sessionModel = {
      exists: async (uuid: string) => records.has(uuid),
      get: async (uuid: string) => {
        single++;
        return records.get(uuid);
      },
      getMany: async (uuids: string[]) => {
        groups.push(uuids);
        return uuids.map(uuid => records.get(uuid));
      },
      create: async (data: any) => records.set(data.uuid, JSON.parse(JSON.stringify(data)))
    };
    const { session, headers } = await this.cookie();
    const connections = [await this.connect(headers), await this.connect(headers)];
    single = 0;
    this.elapse(11000);
    await prepare(connections.map(connection => getSessionCredential(connection.session)));
    for (const { context } of connections) await checkLiveSession(context);
    assert.deepStrictEqual(groups, [[session.uuid]]);
    assert.strictEqual(single, 0);
    records.clear();
    this.elapse(11000);
    await prepare(connections.map(connection => getSessionCredential(connection.session)));
    await assert.rejects(checkLiveSession(connections[0].context), SessionEnded);
    assert.strictEqual(single, 0);
  }

  /**
   * Open connections that are all checked in the same second, with a clock that only moves when the test wants
   * @param count - number of users
   * @param read - reads a group of users
   * @returns the connections, and a function that does some rounds of checks
   */
  async connections(count: number, read: (ids: string[]) => Promise<void>) {
    const parameters: any = useService("SessionManager").getParameters();
    parameters.connectionCheckInterval = 1;
    parameters.connectionGrace = 20;
    const { getMany } = RevokedAccess.getRepository() as any;
    assert.ok(getMany);
    registerUserResolver({
      resolve: async () => ({}) as any,
      resolveMany: async ids => {
        await read(ids);
        return ids.map(() => ({}) as any);
      }
    });
    const opened: any[] = [];
    for (let i = 0; i < count; i++) {
      const { user, headers } = await this.bearer();
      opened.push({ user, headers });
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Date.now() });
    for (const connection of opened) Object.assign(connection, await this.connect(connection.headers));
    return opened;
  }

  @test({ timeout: 90000 })
  async aUserThatCannotBeReadDoesNotEndTheOthers() {
    let bad: string;
    const opened = await this.connections(150, async ids => {
      if (ids.includes(bad)) throw new Error("bad record");
    });
    try {
      bad = opened[42].user;
      await this.revokeKey(`user:${opened[43].user}`);
      await vi.advanceTimersByTimeAsync(15000);
      // In the group of the bad one, and after the 10 seconds a denylist entry is reused
      assert.deepStrictEqual(
        opened.filter(({ errors }) => errors.length).map(({ user }) => user),
        [opened[43].user]
      );
      assert.ok(opened[43].errors[0] instanceof SessionEnded);
      await vi.advanceTimersByTimeAsync(45000);
      assert.deepStrictEqual(
        opened.filter(({ errors }) => errors.length).map(({ user }) => user),
        [bad, opened[43].user]
      );
      assert.ok(opened[42].errors[0] instanceof SessionUnverified);
    } finally {
      vi.useRealTimers();
    }
  }

  @test({ timeout: 90000 })
  async aSlowReadDoesNotDelayTheOthersNorTheNextRound() {
    let slow = false;
    const opened = await this.connections(150, ids =>
      slow && ids.includes(opened[42].user) ? new Promise(() => {}) : Promise.resolve()
    );
    const manager: any = useService("SessionManager");
    const { isActive } = manager;
    const checked = new Map<string, number>();
    manager.isActive = async (session: Session, credential: any) => {
      checked.set(credential.userId, (checked.get(credential.userId) ?? 0) + 1);
      return isActive.call(manager, session, credential);
    };
    try {
      await vi.advanceTimersByTimeAsync(2000);
      slow = true;
      // The users are read again once the first answers are too old: some are in the slow group, the others are not
      await vi.advanceTimersByTimeAsync(10000);
      checked.clear();
      await vi.advanceTimersByTimeAsync(3000);
      const twice = opened.filter(({ user }) => checked.get(user) >= 2);
      assert.ok(twice.length >= 50, `${twice.length} go on with their rounds`);
      assert.ok(!checked.has(opened[42].user));
      await vi.advanceTimersByTimeAsync(20000);
      assert.deepStrictEqual(
        opened.filter(({ errors }) => errors.length),
        []
      );
      assert.ok(opened.every(({ user }) => checked.has(user)));
    } finally {
      delete manager.isActive;
      vi.useRealTimers();
    }
  }

  @test
  async aUserCreatedAfterItsFirstConnectionIsNotLost() {
    const users = new Set<string>();
    const resolve = async (id: string) => (users.has(id) ? ({} as any) : undefined);
    registerUserResolver({ resolve });
    const { user, headers } = await this.bearer();
    const first = await this.connect(headers);
    await checkLiveSession(first.context);
    users.add(user);
    const second = await this.connect(headers);
    await checkLiveSession(second.context);
    assert.deepStrictEqual(second.errors, []);
    users.delete(user);
    this.elapse(11000);
    await assert.rejects(checkLiveSession(second.context), SessionEnded);
  }

  /**
   * Replace the checks of the session manager, with a clock that only moves when the test wants
   * @param run - the test, given the number of checks made alone
   */
  async withChecks(run: (manager: any, asked: () => number) => Promise<void>) {
    const manager: any = useService("SessionManager");
    Object.assign(manager.getParameters(), { connectionCheckInterval: 1, connectionGrace: 2 });
    let asked = 0;
    manager.isActive = async () => {
      asked++;
      return true;
    };
    // On a whole second: the next check is exactly one second later
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Math.ceil(Date.now() / 1000) * 1000 });
    try {
      await run(manager, () => asked);
    } finally {
      vi.useRealTimers();
      delete manager.prepareChecks;
      delete manager.isActive;
    }
  }

  @test
  async aGroupThatCannotBeReadIsAFailedCheck() {
    const headers = [(await this.bearer()).headers, (await this.bearer()).headers];
    await this.withChecks(async (manager, asked) => {
      let groups = 0;
      const everything = async () => {
        groups++;
        // Whatever a store throws
        throw undefined;
      };
      // Or only the reads of a connection
      const each = (credentials: any[]) => {
        groups++;
        return credentials.map(() => Promise.reject(undefined));
      };
      for (const [i, prepareChecks] of [everything, each].entries()) {
        groups = 0;
        manager.prepareChecks = prepareChecks;
        const { errors } = await this.connect(headers[i]);
        await vi.advanceTimersByTimeAsync(9000);
        assert.strictEqual(errors.length, 1);
        assert.ok(errors[0] instanceof SessionUnverified);
        assert.strictEqual(groups, 2, "once, then after 5 seconds");
        assert.strictEqual(asked(), 0, "the store is not asked for each connection");
      }
    });
  }

  @test
  async aConnectionLeftOutOfARoundIsNotCheckedAlone() {
    const headers = [(await this.bearer()).headers, (await this.bearer()).headers];
    await this.withChecks(async (manager, asked) => {
      manager.getParameters().connectionGrace = 300;
      manager.prepareChecks = (credentials: any[]) => credentials.map(() => Promise.reject(new Error("store is down")));
      await this.connect(headers[0]);
      await vi.advanceTimersByTimeAsync(1500);
      let rounds = 0;
      // The other one is read for so long that the failure of the first one is old in the meantime
      manager.prepareChecks = (credentials: any[]) => {
        rounds++;
        assert.strictEqual(credentials.length, 1);
        vi.setSystemTime(Date.now() + 5000);
        return [Promise.reject(new Error("store is down"))];
      };
      await this.connect(headers[1]);
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(rounds, 1);
      assert.strictEqual(asked(), 0);
    });
  }

  @test
  async noRejectionIsLeftWithoutHandler() {
    const headers = [(await this.bearer()).headers, (await this.bearer()).headers];
    const unhandled: any[] = [];
    const listener = (reason: any) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    // Node.js reports them once the microtasks are done
    const turns = async () => {
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    };
    try {
      await this.withChecks(async manager => {
        const late: ((reason: any) => void)[] = [];
        let rounds = 0;
        manager.prepareChecks = () => {
          rounds++;
          return [
            Promise.reject(new Error("at once")),
            new Promise((_, reject) => late.push(reject)),
            // One that belongs to no connection
            Promise.reject(new Error("too many"))
          ];
        };
        for (const header of headers) await this.connect(header);
        await vi.advanceTimersByTimeAsync(1000);
        await turns();
        assert.strictEqual(rounds, 1);
        // The connections close, then the answer comes
        this.stops.splice(0).forEach(stop => stop());
        await turns();
        late.forEach(reject => reject(new Error("late")));
        await turns();
        // Later than anything waits for it
        for (const header of headers) await this.connect(header);
        await vi.advanceTimersByTimeAsync(1000);
        await vi.advanceTimersByTimeAsync(40000);
        late.forEach(reject => reject(new Error("too late")));
        await turns();
        assert.ok(rounds >= 2);
      });
      assert.deepStrictEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", listener);
    }
  }

  @test
  async checksThatNeverAnswerAreFailedChecks() {
    const { headers } = await this.bearer();
    await this.withChecks(async manager => {
      manager.prepareChecks = () => new Promise(() => {});
      const { errors } = await this.connect(headers);
      await vi.advanceTimersByTimeAsync(120000);
      assert.strictEqual(errors.length, 1);
      assert.ok(errors[0] instanceof SessionUnverified);
    });
  }

  @test
  async aRunThatThrowsAfterTheEndLeavesNoRejection() {
    const session = new Session();
    session.login("over", "over");
    setSessionCredential(session, { userId: "over", expiresAt: Date.now() - 1000, isActive: async () => true });
    const unhandled: any[] = [];
    const listener = (reason: any) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const context = { getSession: () => session, endSession: () => {}, getExtension: (): any => undefined };
      const run = () => {
        throw new Error("at once");
      };
      await assert.rejects(whileSessionLives(context, run), /at once/);
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
      assert.deepStrictEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", listener);
    }
  }

  @test
  async aFarExpiryDoesNotEndTheConnection() {
    const parameters: any = useService("SessionManager").getParameters();
    parameters.connectionCheckInterval = 3600 * 24 * 365;
    const manager: any = useService("SessionManager");
    let checks = 0;
    manager.prepareChecks = async () => checks++;
    try {
      const session = new Session();
      session.login("far", "far");
      setSessionCredential(session, {
        userId: "far",
        expiresAt: Date.now() + 3600000 * 24 * 365,
        isActive: async () => true
      });
      const errors: any[] = [];
      this.stops.push(watchSession({ getSession: () => session }, error => errors.push(error)));
      await new Promise(resolve => setTimeout(resolve, 1100));
      assert.deepStrictEqual(errors, []);
      assert.strictEqual(checks, 0);
    } finally {
      delete manager.prepareChecks;
    }
  }

  @test
  async aTimerThatFiresBeforeTheExpiryWaitsAgain() {
    const session = new Session();
    session.login("early", "early");
    const credential = { userId: "early", expiresAt: Date.now() + 50, isActive: async () => true };
    setSessionCredential(session, credential);
    const errors: any[] = [];
    this.stops.push(watchSession({ getSession: () => session }, error => errors.push(error)));
    // Like a delay longer than a timer can wait
    credential.expiresAt = Date.now() + 2000;
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.deepStrictEqual(errors, []);
    await until(() => errors.length === 1);
    assert.ok(errors[0] instanceof SessionEnded);
  }

  @test
  async aRightThatCannotBeAskedIsKeptForAWhile() {
    const parameters: any = useService("SessionManager").getParameters();
    parameters.connectionCheckInterval = 1;
    parameters.connectionGrace = 3;
    const { context, errors } = await this.connect((await this.bearer()).headers);
    let asked = 0;
    let answer = async () => {
      throw new Error("store is down");
    };
    const ends: any[] = [];
    this.stops.push(
      watchSession(
        context,
        error => ends.push(error),
        () => {
          asked++;
          return answer();
        }
      )
    );
    await until(() => asked === 1);
    assert.deepStrictEqual(ends, []);
    await until(() => ends.length === 1);
    assert.ok(ends[0] instanceof SessionUnverified);
    assert.deepStrictEqual(errors, [], "the other watchers of the session go on");
    // Refused, then nothing is asked anymore
    answer = async () => {
      throw new Forbidden("not anymore");
    };
    this.stops.push(
      watchSession(
        context,
        error => ends.push(error),
        () => answer()
      )
    );
    await until(() => ends.length === 2);
    assert.ok(ends[1] instanceof Forbidden);
    assert.deepStrictEqual(errors, []);
    // Closed while it is asked
    let refused = false;
    const stop = watchSession(
      context,
      error => ends.push(error),
      async () => {
        stop();
        refused = true;
        throw new Forbidden("not anymore");
      }
    );
    await until(() => refused);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.strictEqual(ends.length, 2);
  }

  @test
  async aCredentialThatExpiresWhileTheStoresAreDownEndsTheConnection() {
    const parameters: any = useService("SessionManager").getParameters();
    parameters.connectionCheckInterval = 1;
    const manager: any = useService("SessionManager");
    const session = new Session();
    session.login("expiring", "expiring");
    const credential = { userId: "expiring", expiresAt: Date.now() + 3600000, isActive: async () => true };
    setSessionCredential(session, credential);
    manager.prepareChecks = async () => {
      credential.expiresAt = Date.now() - 1;
      throw new Error("store is down");
    };
    const errors: any[] = [];
    try {
      this.stops.push(watchSession({ getSession: () => session }, error => errors.push(error)));
      await until(() => errors.length === 1);
      assert.ok(errors[0] instanceof SessionEnded);
    } finally {
      delete manager.prepareChecks;
    }
  }

  @test
  async aRunningOperationIsAskedAgain() {
    const roles = { current: ["admin"] as string[] | undefined, failing: false };
    registerUserResolver({
      resolve: async () => {
        if (roles.failing) throw new Error("store is down");
        const { current } = roles;
        return { getRoles: () => current } as any;
      }
    });
    const { context } = await this.connect((await this.bearer()).headers);
    const id = "Live.Renewed";
    const operations: any = useInstanceStorage().operations;
    const calls: any[] = [];
    let allowed = true;
    const authorizer: any = async (_ctx: any, operation: string, _def: any, options: any) => {
      if (operation === id) calls.push({ ...options });
      return allowed || operation !== id;
    };
    registerOperationAuthorizer(authorizer);
    let running: () => void;
    let done: () => void;
    class Renewed extends LiveDocument {
      static act = true;
      static canAct() {
        return Renewed.act;
      }
      static ref(): any {
        return { get: async () => new Renewed() };
      }
      static async all() {
        running();
        await new Promise<void>(resolve => (done = resolve));
      }
      async one() {
        await Renewed.all();
      }
    }
    const getModel = useApplication().getModel;
    (useApplication() as any).getModel = function patched(...args: any[]) {
      return args[0] === "Test/Renewed" ? Renewed : (getModel as any).apply(this, args);
    };
    try {
      for (const method of ["all", "one"]) {
        operations[id] = {
          id,
          model: "Test/Renewed",
          method,
          static: method === "all",
          input: "void",
          output: "void",
          permission: "roles CONTAINS 'admin'"
        };
        roles.current = ["admin"];
        this.elapse(11000);
        const started = new Promise<void>(resolve => (running = resolve));
        const call = callOperation(context, id);
        await Promise.race([started, call]);
        const renew = context.getExtension<() => Promise<void>>(OPERATION_RENEWAL);
        calls.length = 0;
        await renew();
        assert.strictEqual(calls[0].renewal, true);
        assert.strictEqual(calls[0].probe, false);
        allowed = false;
        await assert.rejects(renew(), /PermissionDenied/);
        allowed = true;
        Renewed.act = false;
        await assert.rejects(renew(), /not allowed/);
        Renewed.act = true;
        roles.failing = true;
        this.elapse(11000);
        await assert.rejects(renew(), /Cannot read the roles/);
        roles.failing = false;
        this.elapse(11000);
        roles.current = [];
        await assert.rejects(renew(), /PermissionDenied/);
        done();
        await call;
        assert.strictEqual(context.getExtension(OPERATION_RENEWAL), undefined);
      }
    } finally {
      delete operations[id];
      (useApplication() as any).getModel = getModel;
      unregisterOperationAuthorizer(authorizer);
    }
  }
}
