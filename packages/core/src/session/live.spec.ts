import { suite, test } from "@webda/test";
import * as assert from "assert";
import WebSocket from "ws";
import { WebdaApplicationTest } from "../test/index.js";
import { TestApplication } from "../test/objects.js";
import { HttpServer } from "../services/httpserver.service.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { useApplication } from "../application/hooks.js";
import { registerSchema } from "../schemas/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { callOperation, registerOperation } from "../core/operations.js";
import { registerCertificateResolver, registerUserResolver, useService } from "../core/hooks.js";
import { useContext } from "../contexts/execution.js";
import { HttpContext } from "../contexts/httpcontext.js";
import { WebContext } from "../contexts/webcontext.js";
import { RevokedAccess } from "../models/revokedaccess.model.js";
import { SessionEnded, SessionUnverified } from "../errors/errors.js";
import { refreshSessionRoles } from "../contexts/sessionroles.js";
import { SimpleOperationContext } from "../contexts/simplecontext.js";
import { checkLiveSession, toSocketClose, watchSession } from "./live.js";
import { type BearerTokenResolver, registerBearerResolver, unregisterBearerResolver } from "./manager.model.js";
import { getSessionCredential, Session, setSessionCredential } from "./session.js";

/** Longest wait of a test, far above the one second between two checks */
const PATIENCE = 15000;

const state = { streamed: 0, ended: 0 };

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
    } finally {
      state.ended++;
    }
  }

  /** The operation started on an open connection */
  async who() {}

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
      const operations = useInstanceStorage().operations;
      (useService("RESTService" as any) as any).exposeServiceOperations({
        "Live.Connect": operations["Live.Connect"],
        "Live.Ticks": operations["Live.Ticks"]
      });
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
    await this.revokeElsewhere(`sid:${session.sid}`);
    assert.deepStrictEqual(await ends(closed), { code: 4401, reason: "Session ended" });
    await until(() => state.ended > ended);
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
    // A normal request, and a context without session, are not concerned
    this.stops.splice(0).forEach(done => done());
    await checkLiveSession(context);
    watchSession({ getSession: () => undefined }, () => assert.fail("nothing to end"))();
    await checkLiveSession(new SimpleOperationContext());
  }
}
