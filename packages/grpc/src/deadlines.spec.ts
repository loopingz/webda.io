import { suite, test } from "@webda/test";
import * as assert from "assert";
import { connect, type ClientHttp2Session } from "node:http2";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  type WebContext,
  OperationContext,
  createSubnetChecker,
  useContext,
  useCoreEvents,
  useService
} from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { useWorkerOutput } from "@webda/workout";
import { GRPC_FIXTURE_SERVICES, GrpcFixtureService, fixtureState, registerGrpcFixture } from "../test/fixture.js";
import { GrpcStatus, parseGrpcTimeout } from "./grpc-stream.js";
import { GrpcService, GrpcServiceParameters } from "./grpcservice.service.js";

const protoFile = join(mkdtempSync(join(tmpdir(), "grpc-deadlines-")), "app.proto");

/**
 * Polls until a condition holds
 * @param check - the condition
 * @param ms - timeout
 */
async function until(check: () => boolean, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise(r => setTimeout(r, 10));
  }
}

/** What a client saw of a call */
type Call = {
  status?: string;
  message?: string;
  closed: boolean;
  messages: number;
  end(frame?: Buffer): void;
  write(frame: Buffer): void;
};

@suite
class GrpcDeadlinesTest extends WebdaApplicationTest {
  session: ClientHttp2Session;
  definition: any;

  getTestConfiguration(): any {
    return {
      services: {
        ...GRPC_FIXTURE_SERVICES,
        HttpServer: { type: "Webda/HttpServer", port: 0, h2c: true, maxConcurrentStreams: 300, maxConnections: 0 },
        Grpc: {
          type: "Webda/GrpcService",
          protoFile,
          operations: ["Fixture.*"],
          requestTimeout: 200,
          streamIdleTimeout: 200,
          answeredStreamTimeout: 500
        }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GrpcFixtureService", GrpcFixtureService);
    app.addModda("Webda/HttpServer", HttpServer);
    app.addModda("Webda/GrpcService", GrpcService);
  }

  /** @returns the gRPC service */
  get service(): GrpcService {
    return useService("Grpc" as any) as unknown as GrpcService;
  }

  /**
   * Start the h2c server once and connect an HTTP/2 client: the calls are written frame by frame
   * @returns the client session
   */
  async connect(): Promise<ClientHttp2Session> {
    if (this.session) return this.session;
    registerGrpcFixture();
    await this.service.build();
    this.service.loadDefinitions();
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    await until(() => http.server?.listening);
    this.definition = protoLoader.loadSync(protoFile, { keepCase: true, defaults: true, oneofs: false });
    this.session = connect(`http://127.0.0.1:${http.server.address().port}`);
    this.session.on("error", () => {});
    await new Promise(resolve => this.session.once("remoteSettings", resolve));
    return this.session;
  }

  async afterAll() {
    this.session?.destroy();
    await (useService("HttpServer" as any) as any)?.stop?.();
    await super.afterAll?.();
  }

  /**
   * A framed request message
   * @param method - the method
   * @param message - the message
   * @returns the frame
   */
  frame(method: string, message: any): Buffer {
    const body: Buffer = this.definition["webda.FixtureService"][method].requestSerialize(message);
    const header = Buffer.alloc(5);
    header.writeUInt32BE(body.length, 1);
    return Buffer.concat([header, body]);
  }

  /**
   * Open a call, sending its headers only
   * @param method - the method
   * @param metadata - the metadata of the call
   * @returns what the client sees of it
   */
  async open(method: string, metadata: Record<string, string> = {}): Promise<Call> {
    const session = await this.connect();
    const req = session.request({
      ":method": "POST",
      ":path": `/webda.FixtureService/${method}`,
      "content-type": "application/grpc",
      te: "trailers",
      ...metadata
    });
    const call: Call = { closed: false, messages: 0, end: frame => req.end(frame), write: frame => req.write(frame) };
    const read = (headers: any) => {
      call.status = headers["grpc-status"] ?? call.status;
      call.message = headers["grpc-message"] ?? call.message;
    };
    req.on("response", read);
    req.on("trailers", read);
    req.on("data", () => call.messages++);
    req.on("error", () => {});
    // The server ended its side: a gRPC client then resets a call it had not finished sending
    req.on("end", () => req.close());
    req.on("close", () => (call.closed = true));
    return call;
  }

  @test
  async aCallWithoutItsRequestMessageExpires() {
    const before = fixtureState.echoCalls;
    const calls: Call[] = [];
    for (let i = 0; i < 200; i++) calls.push(await this.open("Echo"));
    // Nothing more is sent: the server ends every call by itself
    await until(() => calls.every(call => call.closed));
    assert.deepStrictEqual([...new Set(calls.map(call => call.status))], [String(GrpcStatus.DEADLINE_EXCEEDED)]);
    assert.strictEqual(decodeURIComponent(calls[0].message!), "The request message was not received in time");
    assert.strictEqual(fixtureState.echoCalls, before, "the operation never ran");
    assert.strictEqual((this.service as any).clients.calls.total, 0);
    // A call that sends its message is served
    const served = await this.open("Echo");
    served.end(this.frame("Echo", { text: "hi" }));
    await until(() => served.closed);
    assert.strictEqual(served.status, "0");
  }

  @test
  async theDeadlineOfTheClientIsHonoured() {
    fixtureState.ticksClosed = false;
    const call = await this.open("Ticks", { "grpc-timeout": "100m" });
    call.end(this.frame("Ticks", { n: 3 }));
    // The operation waits after its first tick: the deadline ends it
    await until(() => call.closed);
    assert.strictEqual(call.status, String(GrpcStatus.DEADLINE_EXCEEDED));
    assert.strictEqual(decodeURIComponent(call.message!), "Deadline exceeded");
    assert.strictEqual(call.messages, 1);
    // The operation is cancelled: it stops when it comes back from what it awaits
    fixtureState.open();
    await until(() => fixtureState.ticksClosed);
  }

  @test
  async aStreamedInputFailsAtTheDeadline() {
    fixtureState.sums = [];
    const call = await this.open("Sum", { "grpc-timeout": "1S" });
    call.write(this.frame("Sum", { value: 1 }));
    await until(() => call.closed && fixtureState.sums.length > 0);
    assert.strictEqual(call.status, String(GrpcStatus.DEADLINE_EXCEEDED));
    assert.deepStrictEqual(fixtureState.sums, ["cut after 1: OperationCancelledError"]);
  }

  @test
  async aDeadlineAfterTheClientLeftAnswersNothing() {
    fixtureState.ticksClosed = false;
    const session = await this.connect();
    const req = session.request({
      ":method": "POST",
      ":path": "/webda.FixtureService/Ticks",
      "content-type": "application/grpc",
      te: "trailers",
      "grpc-timeout": "300m"
    });
    req.on("error", () => {});
    const received = new Promise(resolve => req.once("data", resolve));
    req.end(this.frame("Ticks", { n: 3 }));
    await received;
    // The client cancels while the operation waits: its deadline then passes on a call that is already over
    req.close();
    await new Promise(resolve => setTimeout(resolve, 2500));
    fixtureState.open();
    await until(() => fixtureState.ticksClosed);
    await until(() => (this.service as any).clients.calls.total === 0);
  }

  @test
  async aSilentStreamLastsWhileItsClientAnswers() {
    fixtureState.connectClosed = false;
    const http = useService("HttpServer" as any) as any;
    const session = await this.connect();
    const [serverSession] = http.sessions;
    // The timeout of a silent connection, which Node.js does not postpone on a ping
    serverSession.setTimeout(1500, () => serverSession.destroy());
    let pings = 0;
    session.on("ping", () => pings++);
    try {
      // The server greets, then nobody sends anything
      const call = await this.open("Connect");
      await until(() => pings >= 12);
      assert.strictEqual(call.closed, false);
      assert.strictEqual(call.messages, 1);
      call.end(this.frame("Connect", { frame: "bye" }));
      await until(() => call.closed);
      assert.strictEqual(call.status, "0");
    } finally {
      serverSession.setTimeout(0);
    }
    await until(() => fixtureState.connectClosed);
  }

  @test
  async aSilentStreamEndsWhenItsClientDoesNotAnswer() {
    const alive = vi.spyOn((this.service as any).sessions, "isAlive").mockResolvedValue(false);
    try {
      const call = await this.open("Connect");
      await until(() => call.closed);
      assert.strictEqual(call.status, String(GrpcStatus.DEADLINE_EXCEEDED));
      assert.strictEqual(decodeURIComponent(call.message!), "The client of the silent stream does not answer");
    } finally {
      alive.mockRestore();
    }
  }

  /**
   * Run with other limits, and the clients told by their `x-forwarded-for`
   * @param limits - the parameters to change
   * @param run - what to run
   */
  async withLimits(limits: Partial<GrpcServiceParameters>, run: () => Promise<void>): Promise<void> {
    await this.connect();
    const parameters: any = this.service.getParameters();
    const previous = Object.fromEntries(Object.keys(limits).map(name => [name, parameters[name]]));
    const http = useService("HttpServer" as any) as any;
    Object.assign(parameters, limits);
    http.subnetChecker = createSubnetChecker(["127.0.0.1"]);
    try {
      await run();
    } finally {
      Object.assign(parameters, previous);
      http.subnetChecker = undefined;
    }
  }

  /**
   * Call an operation that answers
   * @param metadata - the metadata of the call
   * @returns its status and message
   */
  async echo(metadata: Record<string, string> = {}): Promise<string> {
    const call = await this.open("Echo", metadata);
    call.end(this.frame("Echo", { text: "hi" }));
    await until(() => call.closed);
    return `${call.status} ${decodeURIComponent(call.message ?? "")}`.trim();
  }

  /**
   * Leave runs that never resume: calls cancelled after their first message
   * @param count - how many
   * @param metadata - the metadata of the calls
   */
  async abandon(count: number, metadata: Record<string, string>): Promise<void> {
    const session = await this.connect();
    for (let i = 0; i < count; i++) {
      const req = session.request({
        ":method": "POST",
        ":path": "/webda.FixtureService/Ticks",
        "content-type": "application/grpc",
        ...metadata
      });
      req.on("error", () => {});
      const received = new Promise(resolve => req.once("data", resolve));
      req.end(this.frame("Ticks", { n: 2 }));
      await received;
      if (!("grpc-timeout" in metadata)) req.close();
    }
    await until(() => (this.service as any).clients.calls.total === 0);
  }

  @test
  async theRunsAClientAbandonsOnlyCountAgainstIt() {
    const { abandoned } = (this.service as any).clients;
    const first = { "x-forwarded-for": "198.51.100.1" };
    const second = { "x-forwarded-for": "198.51.100.2" };
    const refusal = `${GrpcStatus.RESOURCE_EXHAUSTED} Too many cancelled calls still running`;
    await this.withLimits(
      { maxAbandonedRunsPerClient: 6, maxAbandonedRuns: 7, abandonedRunTimeout: 3000 },
      async () => {
        // Cancelled by the client, then ended by their deadline
        await this.abandon(3, first);
        await this.abandon(3, { ...first, "grpc-timeout": "50m" });
        assert.strictEqual(abandoned.held.get("address:198.51.100.1"), 6);
        // Its calls are refused, to any operation, and the ones of the others are not, to the same operation neither
        assert.strictEqual(await this.echo(first), refusal);
        assert.strictEqual(await this.echo(second), "0");
        await this.abandon(1, second);
        // The total is reached: still nothing for a client that abandoned nothing
        assert.strictEqual(await this.echo({ "x-forwarded-for": "198.51.100.3" }), "0");
        assert.strictEqual(await this.echo(second), "0");
        assert.strictEqual(await this.echo(first), refusal);
        // A run that never returns is not held against its client for ever
        const output = useWorkerOutput();
        const logged = vi.spyOn(output, "log");
        try {
          await until(() => abandoned.total === 0);
          const warnings = logged.mock.calls.filter(args => args[0] === "WARN").map(args => args.join(" "));
          assert.ok(warnings.length > 0);
          for (const warning of warnings) assert.match(warning, /\[gRPC Fixture.Ticks\] still running/);
        } finally {
          logged.mockRestore();
        }
        assert.strictEqual(await this.echo(first), "0");
      }
    );
  }

  /**
   * A parameter that the service reads when it starts is read in a `parameters.with()` callback, or is listed here: its
   * change is applied with a warning
   */
  @test
  whatIsOnlyReadAtTheStart() {
    assert.deepStrictEqual(getStartReads("Grpc"), []);
  }

  @test
  async anOperationExcludedByAChangeIsNotServed() {
    await this.withLimits({}, async () => {
      assert.strictEqual(await this.echo(), "0");
      try {
        assert.deepStrictEqual(await changeParameters({ Grpc: { operations: ["Fixture.*", "!Fixture.Echo"] } }), []);
        assert.match(await this.echo(), new RegExp(`^${GrpcStatus.UNIMPLEMENTED} `));
      } finally {
        await changeParameters({});
      }
      assert.strictEqual(await this.echo(), "0");
    });
  }

  @test
  async theLimitsFollowTheConfiguration() {
    const client = { "x-forwarded-for": "198.51.100.77" };
    const change = async (Grpc: any) => assert.deepStrictEqual(await changeParameters({ Grpc }), []);
    const connect = async () => {
      const call = await this.open("Connect", client);
      await until(() => call.closed || call.messages === 1);
      return call;
    };
    await this.withLimits({}, async () => {
      const held: Call[] = [await connect()];
      try {
        assert.strictEqual(await this.echo(client), "0");
        await change({ maxConcurrentCalls: 1 });
        assert.strictEqual(await this.echo(client), `${GrpcStatus.RESOURCE_EXHAUSTED} Too many calls in progress`);
        await change({ maxCallsPerClient: 1 });
        assert.strictEqual(await this.echo(client), `${GrpcStatus.RESOURCE_EXHAUSTED} Too many calls in progress`);
        await change({ maxStreamsPerClient: 1 });
        assert.strictEqual(await this.echo(client), "0");
        assert.strictEqual((await connect()).status, String(GrpcStatus.RESOURCE_EXHAUSTED));
        // The time left to send a message
        await change({ requestTimeout: 600000 });
        held.push(await connect());
        const patient = await this.open("Echo", client);
        await until(() => (this.service as any).clients.calls.total === held.length + 1);
        await change({});
        const late = await this.open("Echo", client);
        await until(() => late.closed);
        assert.strictEqual(late.status, String(GrpcStatus.DEADLINE_EXCEEDED));
        assert.strictEqual(patient.closed, false);
        patient.end(this.frame("Echo", { text: "hi" }));
        await until(() => patient.closed);
        assert.strictEqual(patient.status, "0");
      } finally {
        await changeParameters({});
        for (const call of held) call.end(this.frame("Connect", { frame: "bye" }));
      }
      await until(() => held.every(call => call.closed));
    });
  }

  @test
  async theStreamsOfAClientLeaveRoomForTheOthers() {
    const first = { "x-forwarded-for": "2001:db8:1::1" };
    await this.withLimits({ maxStreamsPerClient: 3, maxCallsPerClient: 5, maxConcurrentCalls: 6 }, async () => {
      const streams: Call[] = [];
      // They only answer the pings; a new address of the same network is the same client
      for (let i = 0; i < 3; i++) streams.push(await this.open("Connect", { "x-forwarded-for": `2001:db8:1:${i}::1` }));
      await until(() => streams.every(call => call.messages === 1));
      const refused = await this.open("Connect", first);
      await until(() => refused.closed);
      assert.strictEqual(refused.status, String(GrpcStatus.RESOURCE_EXHAUSTED));
      assert.strictEqual(decodeURIComponent(refused.message!), "Too many streams in progress");
      // Its other calls, and the ones of the others, are served
      assert.strictEqual(await this.echo(first), "0");
      const other = await this.open("Connect", { "x-forwarded-for": "2001:db8:2::1" });
      await until(() => other.messages === 1);
      for (const call of [...streams, other]) call.end(this.frame("Connect", { frame: "bye" }));
      await until(() => [...streams, other].every(call => call.closed));
      assert.strictEqual((this.service as any).clients.streams.total, 0);
    });
  }

  @test
  async aUserHasItsOwnShareBehindASharedAddress() {
    const user = vi.spyOn(OperationContext.prototype, "getCurrentUserId").mockImplementation(function userOfTheCall(
      this: any
    ) {
      return this.getHttpContext?.()?.getUniqueHeader("x-user");
    });
    try {
      await this.withLimits({ maxCallsPerClient: 1 }, async () => {
        const held: Call[] = [];
        for (const metadata of [{}, { "x-user": "u1" }] as Record<string, string>[]) {
          const call = await this.open("Connect", metadata);
          held.push(call);
          await until(() => call.messages === 1);
          assert.strictEqual(await this.echo(metadata), `${GrpcStatus.RESOURCE_EXHAUSTED} Too many calls in progress`);
        }
        // The address and another user are full, this one is not
        assert.strictEqual(await this.echo({ "x-user": "u2" }), "0");
        for (const call of held) call.end(this.frame("Connect", { frame: "bye" }));
        await until(() => held.every(call => call.closed));
      });
    } finally {
      user.mockRestore();
    }
  }

  @test
  async aCallThatEndsWhileItsSessionLoadsTakesNoPlace() {
    const session = await this.connect();
    const { arrivals, calls, abandoned } = (this.service as any).clients;
    const before = fixtureState.echoCalls;
    let load: () => void = () => {};
    const init = vi
      .spyOn(OperationContext.prototype, "init")
      .mockImplementation(() => new Promise<any>(resolve => (load = () => resolve(undefined))));
    try {
      const req = session.request({
        ":method": "POST",
        ":path": "/webda.FixtureService/Echo",
        "content-type": "application/grpc"
      });
      req.on("error", () => {});
      req.end(this.frame("Echo", { text: "hi" }));
      await until(() => arrivals.total === 1);
      req.close();
      await until(() => arrivals.total === 0);
      assert.strictEqual(abandoned.total, 1);
      load();
      await until(() => abandoned.total === 0);
      assert.strictEqual(calls.total, 0);
      assert.strictEqual(fixtureState.echoCalls, before);
    } finally {
      init.mockRestore();
    }
  }

  /**
   * Open connections of their own, with one call on each
   * @param count - how many
   * @param method - the method they call
   * @param metadata - the metadata of each call
   * @returns the connections, and what became of their calls
   */
  async connections(
    count: number,
    method: string,
    metadata: (i: number) => Record<string, string> = () => ({})
  ): Promise<{ session: ClientHttp2Session; status?: string; messages: number }[]> {
    await this.connect();
    const port = (useService("HttpServer" as any) as any).server.address().port;
    const all: { session: ClientHttp2Session; status?: string; messages: number }[] = [];
    for (let i = 0; i < count; i++) {
      // In batches, each one answered: the system resets the connections above its listen backlog
      if (i % 50 === 0)
        await Promise.all(all.slice(-50).map(call => until(() => call.status !== undefined || call.messages > 0)));
      const session = connect(`http://127.0.0.1:${port}`);
      session.on("error", () => {});
      const req = session.request({
        ":method": "POST",
        ":path": `/webda.FixtureService/${method}`,
        "content-type": "application/grpc",
        ...metadata(i)
      });
      const opened: { session: ClientHttp2Session; status?: string; messages: number } = { session, messages: 0 };
      const read = (headers: any) => (opened.status = headers["grpc-status"] ?? opened.status);
      req.on("response", read);
      req.on("trailers", read);
      req.on("data", () => opened.messages++);
      req.on("error", () => {});
      if (method === "Echo") req.end(this.frame("Echo", { text: "hi" }));
      all.push(opened);
    }
    return all;
  }

  @test({ timeout: 120000 })
  async everyUserBehindOneAddressIsServed() {
    const user = vi.spyOn(OperationContext.prototype, "getCurrentUserId").mockImplementation(function userOfTheCall(
      this: any
    ) {
      return this.getHttpContext?.()?.getUniqueHeader("x-user");
    });
    const parameters = this.service.getParameters();
    const opened: { session: ClientHttp2Session; status?: string; messages: number }[] = [];
    const users = async (prefix: string) => {
      const calls = await this.connections(300, "Echo", i => ({ "x-user": `${prefix}${i}` }));
      opened.push(...calls);
      await until(() => calls.every(call => call.status !== undefined), 30000);
      assert.deepStrictEqual([...new Set(calls.map(call => call.status))], ["0"]);
      // One connection each, kept
      assert.strictEqual(calls.filter(call => call.session.closed || call.session.destroyed).length, 0);
    };
    try {
      await users("a");
      // An anonymous client at the same address holds all it can: a silent stream on each of its connections
      const held = await this.connections(parameters.maxStreamsPerClient, "Connect");
      opened.push(...held);
      await until(() => held.every(call => call.messages === 1), 30000);
      // and as many connections as it can without any call
      const idle = await this.connections(200, "Echo");
      opened.push(...idle);
      await until(() => idle.every(call => call.status !== undefined), 30000);
      await users("b");
    } finally {
      for (const { session } of opened) session.destroy();
      user.mockRestore();
    }
    await until(() => (this.service as any).sessions.sessions.size <= 1, 30000);
  }

  @test
  async theIdleConnectionsOfAnAddressAreLimited() {
    const parameters = this.service.getParameters();
    parameters.maxConnectionsPerClient = 3;
    try {
      const [first] = await this.connections(1, "Connect");
      await until(() => first.messages === 1);
      const idle: { session: ClientHttp2Session; status?: string }[] = [];
      for (let i = 0; i < 4; i++) {
        const [call] = await this.connections(1, "Echo");
        idle.push(call);
        await until(() => call.status !== undefined);
      }
      assert.deepStrictEqual(
        idle.map(call => call.status),
        ["0", "0", "0", "0"]
      );
      // The oldest without a call leave room, the one with a call stays
      await until(() => idle[0].session.destroyed && idle[1].session.destroyed);
      assert.deepStrictEqual(
        [first, idle[2], idle[3]].map(call => call.session.closed),
        [false, false, false]
      );
      for (const { session } of [first, ...idle]) session.destroy();
    } finally {
      parameters.maxConnectionsPerClient = 100;
    }
  }

  @test
  async theConnectionOfAnAnsweredStreamLeftOpenIsClosed() {
    await this.connect();
    const port = (useService("HttpServer" as any) as any).server.address().port;
    const other = connect(`http://127.0.0.1:${port}`);
    other.on("error", () => {});
    let ended = 0;
    let closed = false;
    other.on("close", () => (closed = true));
    for (const method of ["Echo", "Nope", "Echo"]) {
      const req = other.request({
        ":method": "POST",
        ":path": `/webda.FixtureService/${method}`,
        "content-type": "application/grpc"
      });
      req.on("error", () => {});
      req.on("data", () => {});
      // The client reads the answer and never ends its side
      req.on("end", () => ended++);
    }
    await until(() => ended === 3);
    await until(() => closed);
    // The other connections are not concerned
    assert.strictEqual(this.session.destroyed, false);
    assert.strictEqual((this.service as any).sessions.answeredStreams.size, 0);
  }

  @test
  async aStandardClientReadsTheRefusals() {
    await this.connect();
    const pkg: any = grpc.loadPackageDefinition(this.definition).webda;
    const port = (useService("HttpServer" as any) as any).server.address().port;
    const client = new pkg.FixtureService(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
    const failure = (metadata: grpc.Metadata = new grpc.Metadata()) =>
      new Promise<any>(resolve => client.Echo({ text: "hi" }, metadata, (err: any) => resolve(err)));
    const parameters = this.service.getParameters();
    const methods: Map<string, any> = (this.service as any).rpcMethods;
    const path = "/webda.FixtureService/Echo";
    const method = methods.get(path);
    try {
      const forwarded = new grpc.Metadata();
      forwarded.set("x-forwarded-for", "198.51.100.4");
      let err = await failure(forwarded);
      assert.deepStrictEqual([err.code, err.details], [grpc.status.PERMISSION_DENIED, "Forbidden"]);
      parameters.maxConcurrentCalls = 0;
      err = await failure();
      assert.deepStrictEqual([err.code, err.details], [grpc.status.RESOURCE_EXHAUSTED, "Too many calls in progress"]);
      methods.delete(path);
      err = await failure();
      assert.deepStrictEqual([err.code, err.details], [grpc.status.UNIMPLEMENTED, `Method not found: ${path}`]);
    } finally {
      parameters.maxConcurrentCalls = 10000;
      methods.set(path, method);
      client.close();
    }
  }

  @test
  async theCallsAreLimited() {
    const session = await this.connect();
    assert.strictEqual(session.remoteSettings.maxConcurrentStreams, 300);
    const parameters = this.service.getParameters();
    // The place of the only client is the whole total
    parameters.maxConcurrentCalls = 1;
    try {
      const held = await this.open("Ticks");
      held.end(this.frame("Ticks", { n: 2 }));
      await until(() => held.messages === 1);
      const refused = await this.open("Echo");
      refused.end(this.frame("Echo", { text: "hi" }));
      await until(() => refused.closed);
      assert.strictEqual(refused.status, String(GrpcStatus.RESOURCE_EXHAUSTED));
      assert.strictEqual(decodeURIComponent(refused.message!), "Too many calls in progress");
      fixtureState.open();
      await until(() => held.closed);
      assert.strictEqual(held.status, "0");
      // The place is free again
      const served = await this.open("Echo");
      served.end(this.frame("Echo", { text: "hi" }));
      await until(() => served.closed);
      assert.strictEqual(served.status, "0");
    } finally {
      parameters.maxConcurrentCalls = 10000;
    }
  }

  @test
  async theOriginComesFromTheConnection() {
    const seen: any[] = [];
    const off = useCoreEvents("Webda.BeforeOperation", () => {
      const http = useContext<WebContext>().getHttpContext();
      seen.push([http.getClientIp(), http.getProtocol(), http.getHostName(), http.getMethod()]);
    });
    const http = useService("HttpServer" as any) as any;
    const echo = async (metadata: Record<string, string>) => {
      const call = await this.open("Echo", metadata);
      call.end(this.frame("Echo", { text: "hi" }));
      await until(() => call.closed);
      return call.status;
    };
    try {
      assert.strictEqual(await echo({}), "0");
      assert.deepStrictEqual(seen.pop(), ["127.0.0.1", "http:", "127.0.0.1", "POST"]);
      // The headers of a proxy from a peer that is not one: refused, as the HTTP server does
      for (const name of ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port"]) {
        assert.strictEqual(await echo({ [name]: "198.51.100.4" }), String(GrpcStatus.PERMISSION_DENIED), name);
      }
      assert.deepStrictEqual(seen, []);
      // From a trusted proxy they are read
      http.subnetChecker = createSubnetChecker(["127.0.0.1"]);
      const forwarded = {
        "x-forwarded-for": "198.51.100.4",
        "x-forwarded-host": "api.example.com",
        "x-forwarded-proto": "https"
      };
      assert.strictEqual(await echo(forwarded), "0");
      assert.deepStrictEqual(seen.pop(), ["198.51.100.4", "https:", "api.example.com", "POST"]);
    } finally {
      http.subnetChecker = undefined;
      off();
    }
  }
}

describe("gRPC deadlines", () => {
  it("reads the grpc-timeout header", () => {
    assert.strictEqual(parseGrpcTimeout("2H"), 7_200_000);
    assert.strictEqual(parseGrpcTimeout("3M"), 180_000);
    assert.strictEqual(parseGrpcTimeout("4S"), 4000);
    assert.strictEqual(parseGrpcTimeout(["250m", "1S"]), 250);
    assert.strictEqual(parseGrpcTimeout("1500u"), 2);
    assert.strictEqual(parseGrpcTimeout("10n"), 1);
    for (const malformed of [undefined, "", "10", "S", "123456789S", "-1S", "1 S", "1s"]) {
      assert.strictEqual(parseGrpcTimeout(malformed), undefined, String(malformed));
    }
  });

  it("checks the client of a silent stream", async () => {
    vi.useFakeTimers();
    try {
      const service: any = new GrpcService("grpc", new GrpcServiceParameters().load({}));
      let answer: (alive: boolean) => void = () => {};
      const isAlive = vi.fn(() => new Promise<boolean>(resolve => (answer = resolve)));
      service.sessions = { isAlive };
      const expired: string[] = [];
      const arm = () => service.armDeadlines({ headers: {} }, "bidi", (message: string) => expired.push(message));
      let deadlines = arm();
      // Every message postpones the check
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(40_000);
        deadlines.active();
      }
      assert.strictEqual(isAlive.mock.calls.length, 0);
      await vi.advanceTimersByTimeAsync(60_000);
      assert.strictEqual(isAlive.mock.calls.length, 1);
      answer(true);
      await vi.advanceTimersByTimeAsync(60_000);
      assert.strictEqual(isAlive.mock.calls.length, 2);
      // A message while the ping is out counts more than its answer
      deadlines.active();
      answer(false);
      await vi.advanceTimersByTimeAsync(60_000);
      assert.deepStrictEqual(expired, []);
      answer(false);
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(expired.splice(0), ["The client of the silent stream does not answer"]);
      // The call ends while the ping is out
      deadlines = arm();
      await vi.advanceTimersByTimeAsync(60_000);
      deadlines.clear();
      answer(false);
      await vi.advanceTimersByTimeAsync(0);
      deadlines.active();
      await vi.advanceTimersByTimeAsync(100_000);
      assert.deepStrictEqual(expired, []);
    } finally {
      vi.useRealTimers();
    }
  });

  it("arms the deadlines of a call", () => {
    vi.useFakeTimers();
    try {
      const expired: string[] = [];
      const arm = (parameters: any, streaming: string, timeout?: string) =>
        (new GrpcService("grpc", new GrpcServiceParameters().load(parameters)) as any).armDeadlines(
          { headers: timeout ? { "grpc-timeout": timeout } : {} },
          streaming,
          (message: string) => expired.push(message)
        );
      // A unary call: its request message, then the longest duration
      let deadlines = arm({}, "none");
      vi.advanceTimersByTime(59_000);
      deadlines.received();
      vi.advanceTimersByTime(3_500_000);
      assert.deepStrictEqual(expired, []);
      vi.advanceTimersByTime(60_000);
      assert.deepStrictEqual(expired.splice(0), ["Deadline exceeded"]);
      deadlines.clear();
      deadlines = arm({}, "none");
      vi.advanceTimersByTime(60_000);
      assert.deepStrictEqual(expired.splice(0), ["The request message was not received in time"]);
      deadlines.clear();
      // The client asks for less than the server allows, or for more
      deadlines = arm({ requestTimeout: 0 }, "none", "5S");
      vi.advanceTimersByTime(5000);
      assert.deepStrictEqual(expired.splice(0), ["Deadline exceeded"]);
      deadlines = arm({ requestTimeout: 0, maxCallDuration: 1000 }, "none", "5S");
      vi.advanceTimersByTime(1000);
      assert.deepStrictEqual(expired.splice(0), ["Deadline exceeded"]);
      // A delay longer than a timer accepts does not expire the call at once
      deadlines = arm({ requestTimeout: 0, maxCallDuration: 0 }, "none", "99999999H");
      vi.advanceTimersByTime(100_000_000);
      assert.deepStrictEqual(expired, []);
      deadlines.clear();
      // No limit at all
      deadlines = arm({ requestTimeout: 0, maxCallDuration: 0, streamIdleTimeout: 0 }, "bidi");
      deadlines.active();
      vi.advanceTimersByTime(100_000_000);
      assert.deepStrictEqual(expired, []);
      // A stream has no longest duration by default, and one only when it is asked for
      deadlines = arm({ streamIdleTimeout: 0 }, "client");
      vi.advanceTimersByTime(100_000_000);
      assert.deepStrictEqual(expired, []);
      deadlines = arm({ streamIdleTimeout: 0, maxStreamDuration: 5000 }, "bidi");
      vi.advanceTimersByTime(5000);
      assert.deepStrictEqual(expired.splice(0), ["Deadline exceeded"]);
      // A server stream waits for its request like a unary call
      deadlines = arm({ streamIdleTimeout: 0 }, "server");
      vi.advanceTimersByTime(60_000);
      assert.deepStrictEqual(expired.splice(0), ["The request message was not received in time"]);
      deadlines.clear();
      // A request without headers
      (new GrpcService("grpc", new GrpcServiceParameters().load({})) as any).armDeadlines({}, "none", () => {}).clear();
    } finally {
      vi.useRealTimers();
    }
  });
});
