import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  CoreModel,
  EventRepository,
  MemoryRepository,
  type OperationAuthorizer,
  registerOperationAuthorizer,
  registerRepository,
  clearSessionRoles,
  refreshSessionRoles,
  registerUserResolver,
  unregisterOperationAuthorizer,
  useCore,
  useInstanceStorage,
  useService
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { graphql, parse, subscribe } from "graphql";
import { vi } from "vitest";
import { GraphQLService } from "./graphql.service.js";

/** Every object is readable, except those named "hidden": what is refused here is the operation */
class Memo extends CoreModel {
  static role?: string;

  /**
   * @param context - the caller context
   * @param _action - the action
   * @param object - the object
   * @returns whether the object is readable
   */
  static canAct(context: any, _action: string, object?: any): boolean {
    if (Memo.role && object && !context.getSession().roles?.includes(Memo.role)) return false;
    return object?.name !== "hidden";
  }
}
Memo.registerSerializer(true, "GraphQLSubscriptionMemo");

/** A service sending events to the clients */
class Ticker {
  allowed = true;
  listeners = new Set<(event: any) => void>();

  /** @returns the events of the service */
  getClientEvents() {
    return ["Tick"];
  }

  /** @returns whether the caller may listen */
  authorizeClientEvent() {
    return this.allowed;
  }

  /** @returns the maximum of listeners */
  getMaxListeners() {
    return 10;
  }

  /** Keep the maximum of listeners */
  setMaxListeners() {}

  /**
   * @param _event - the event
   * @param listener - the listener
   */
  on(_event: string, listener: (event: any) => void) {
    this.listeners.add(listener);
  }

  /**
   * @param _event - the event
   * @param listener - the listener
   */
  removeListener(_event: string, listener: (event: any) => void) {
    this.listeners.delete(listener);
  }
}

const GET = "Memo.Get";
const QUERY = "Memos.Query";
const SOURCES: Record<string, { source: string; operation: string }> = {
  list: { source: '{ Memos(query: "") { results { uuid name } } }', operation: QUERY },
  object: { source: '{ Memo(uuid: "one") { uuid name } }', operation: GET },
  classEvents: { source: "{ MemosEvents { Updated } }", operation: QUERY },
  objectEvents: { source: '{ MemoEvents(uuid: "one") { Updated } }', operation: GET }
};
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

/** A subscription is authorized like the operation it stands for, when it opens and each time it delivers */
@suite
class SubscriptionAuthorizationTest extends WebdaApplicationTest {
  repository: EventRepository<any>;

  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        DomainService: { type: "Webda/DomainService" },
        GraphQL: { type: "Webda/GraphQLService", models: ["*"], exposeMe: false }
      }
    };
  }

  /**
   * Register the model of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GraphQLService", GraphQLService);
    const schema: any = { type: "object", properties: { uuid: { type: "string" }, name: { type: "string" } } };
    app.getSchemas()["WebdaDemo/Memo"] = schema;
    app.addModel("WebdaDemo/Memo", Memo, {
      Identifier: "WebdaDemo/Memo",
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      PrimaryKey: ["uuid"],
      Events: ["Updated", "Deleted"],
      Schemas: { Input: schema },
      Actions: {},
      Import: "",
      Plural: "Memos",
      Reflection: {}
    } as any);
  }

  /** @returns the service under test */
  get service(): any {
    return useService("GraphQL" as any);
  }

  /** Create the objects, and let the store send its events */
  async prepare() {
    this.repository = new EventRepository(Memo, ["uuid"], new MemoryRepository(Memo, ["uuid"]) as any);
    registerRepository(Memo as any, this.repository as any);
    await Memo.create({ uuid: "one", name: "first" } as any);
    (useCore().getModelStore(Memo as any) as any).authorizeClientEvent = () => true;
  }

  /**
   * Open a subscription through the schema
   * @param source - the selection
   * @param context - the caller context
   * @returns the error code, or a reader of the values and the iterator
   */
  async open(source: string, context: any): Promise<any> {
    const result: any = await subscribe({
      schema: this.service.schema,
      document: parse(`subscription ${source}`),
      contextValue: context
    });
    if (result.errors) return { code: result.errors[0].extensions.code };
    let pending: Promise<any> | undefined;
    return {
      iterator: result,
      next: async (timeout = 3000) => {
        pending ??= result.next();
        const value: any = await Promise.race([
          pending,
          new Promise(resolve => setTimeout(() => resolve("nothing"), timeout))
        ]);
        if (value === "nothing") return value;
        pending = undefined;
        assert.strictEqual(value.value?.errors, undefined, JSON.stringify(value.value?.errors));
        return value.done ? "done" : JSON.parse(JSON.stringify(value.value.data));
      }
    };
  }

  /**
   * Update the object, once the subscription waits for its next value
   * @param next - the reader of the subscription
   * @param name - the new name
   * @param timeout - how long to wait, when nothing should come
   * @returns what the subscription receives
   */
  async update(next: (timeout?: number) => Promise<any>, name: string, timeout?: number): Promise<any> {
    const received = next(timeout);
    await settle();
    await this.repository.update({ uuid: "one", name } as any);
    return received;
  }

  /**
   * Refuse with one of the checks of an operation
   * @param operationId - the operation refused
   * @param context - the caller context
   * @returns the checks, by name: each one refuses until the function it returns is called
   */
  refusals(operationId: string, context: any): Record<string, () => () => void> {
    const operation: any = useInstanceStorage().operations![operationId];
    const session = context.getSession();
    const declare = (definition: any) => () => {
      Object.assign(operation, definition);
      return () => Object.keys(definition).forEach(key => delete operation[key]);
    };
    const withSession = (values: any) => () => {
      const previous = Object.fromEntries(Object.keys(values).map(key => [key, session[key]]));
      Object.assign(session, values);
      return () => {
        Object.assign(session, previous);
      };
    };
    return {
      permission: declare({ permission: "userId = 'nobody'" }),
      mfa: declare({ maxMfaAge: 60 }),
      pendingMfa: withSession({ mfa: "pending" }),
      scopes: withSession({ scopes: ["Other.*"] }),
      authorizer: () => {
        const refuse: OperationAuthorizer = async (_context, id) => id !== operationId || "no";
        registerOperationAuthorizer(refuse);
        return () => unregisterOperationAuthorizer(refuse);
      }
    };
  }

  /** @returns the context of a logged user */
  async caller(): Promise<any> {
    const context = await this.newContext();
    context.newSession();
    context.getSession().login("alice", "test");
    return context;
  }

  @test
  async refusedWhenItOpens() {
    await this.prepare();
    const context = await this.caller();
    for (const [name, { source, operation }] of Object.entries(SOURCES)) {
      for (const [check, refuse] of Object.entries(this.refusals(operation, context))) {
        const restore = refuse();
        try {
          const { code, iterator } = await this.open(source, context);
          await iterator?.return();
          // A second factor that is too old is told apart, as the operation tells it on every transport
          // A session waiting for its second factor has no user: an operation answers it as it answers anybody, and
          // anybody reads these objects. The events of the class are not read through an operation: refused outright
          const anonymous = check === "pendingMfa" && name !== "classEvents";
          const expected = anonymous ? undefined : check === "mfa" ? "OPERATION_REFUSED" : "PERMISSION_DENIED";
          assert.strictEqual(code, expected, `${name} ${check}`);
          const aggregate = await this.open(`{ Aggregate ${source} }`, context);
          await aggregate.iterator?.return();
          assert.strictEqual(aggregate.code, expected, `Aggregate ${name} ${check}`);
        } finally {
          restore();
        }
      }
    }
  }

  @test
  async refusedWhenItDelivers() {
    await this.prepare();
    const removed = vi.spyOn(this.repository, "removeListener" as any);
    const context = await this.caller();
    for (const [name, { source, operation }] of Object.entries(SOURCES)) {
      const field = /\w+/.exec(source)![0];
      for (const [check, refuse] of Object.entries(this.refusals(operation, context))) {
        const { next } = await this.open(source, context);
        assert.notStrictEqual(await next(), "nothing");
        const delivered = await this.update(next, `${check}-before`);
        assert.match(JSON.stringify(delivered), new RegExp(`${check}-before`), `${name} ${check}`);
        const restore = refuse();
        try {
          assert.deepStrictEqual(await this.update(next, `${check}-after`), { [field]: null }, `${name} ${check}`);
          assert.ok(removed.mock.calls.length > 0, "it does not listen any more");
          removed.mockClear();
          assert.strictEqual(await next(), "done", `${name} ${check}`);
        } finally {
          restore();
        }
      }
    }
    // One field of an Aggregate ends, the others go on
    const { next, iterator } = await this.open(
      '{ Aggregate { Memos(query: "") { results { name } } Memo(uuid: "one") { name } } }',
      context
    );
    let last = await next();
    while (last !== "nothing") last = await next(150);
    const restore = this.refusals(QUERY, context).permission();
    try {
      const values = [await this.update(next, "last")];
      for (let value = await next(150); value !== "nothing"; value = await next(150)) values.push(value);
      assert.deepStrictEqual(values.at(-1), { Aggregate: { Memos: null, Memo: { name: "last" } } });
      assert.ok(!JSON.stringify(values.map(value => value.Aggregate.Memos)).includes("last"));
    } finally {
      restore();
      iterator.return();
    }
  }

  @test
  async authorizersSeeTheSubscription() {
    await this.prepare();
    const context = await this.caller();
    const asked: any[] = [];
    const authorizer: OperationAuthorizer = async (_context, id, _operation, options) => {
      asked.push([id, options]);
      return true;
    };
    registerOperationAuthorizer(authorizer);
    try {
      const inputs: Record<string, any> = {
        list: { query: "" },
        object: { uuid: "one" },
        classEvents: { query: "" },
        objectEvents: { uuid: "one" }
      };
      for (const [name, { source, operation }] of Object.entries(SOURCES)) {
        const { next } = await this.open(source, context);
        // Once with the input, after a probe when there is something to check before the input
        assert.deepStrictEqual(asked.pop(), [operation, { input: inputs[name], probe: false }], name);
        for (const call of asked.splice(0)) {
          assert.deepStrictEqual(call, [operation, { input: undefined, probe: true }], name);
        }
        await next();
        await this.update(next, name);
        assert.ok(asked.length > 0, name);
        for (const call of asked.splice(0)) {
          assert.deepStrictEqual(call, [operation, { input: inputs[name], probe: false, renewal: true }], name);
        }
      }
      // The query field stands for the same operation
      await graphql({
        schema: this.service.schema,
        source: '{ Memos(query: "") { results { uuid } } }',
        contextValue: context
      });
      assert.deepStrictEqual(asked, [
        [QUERY, { input: undefined, probe: true }],
        [QUERY, { input: { query: "" }, probe: false }]
      ]);
    } finally {
      unregisterOperationAuthorizer(authorizer);
    }
  }

  @test
  async exposedOperations() {
    await this.prepare();
    const context = await this.caller();
    const operations = useInstanceStorage().operations!;
    // Disabled by its feature flag: like a missing one
    operations[QUERY].featureFlag = "memos-v2";
    try {
      for (const { source } of [SOURCES.list, SOURCES.classEvents]) {
        assert.strictEqual((await this.open(source, context)).code, "NOT_FOUND");
      }
    } finally {
      delete operations[QUERY].featureFlag;
    }
    // Without operation, only the rules of the model apply
    const query = operations[QUERY];
    delete operations[QUERY];
    try {
      const { next, iterator } = await this.open(SOURCES.list.source, context);
      assert.strictEqual((await next()).Memos.results.length, 1);
      await iterator.return();
    } finally {
      operations[QUERY] = query;
    }
  }

  @test
  async anObjectThatBecomesUnreadableSendsNoEvent() {
    await this.prepare();
    const context = await this.caller();
    for (const { source } of [SOURCES.objectEvents, SOURCES.classEvents]) {
      const { next, iterator } = await this.open(source, context);
      await next();
      assert.match(JSON.stringify(await this.update(next, "shown")), /shown/);
      assert.strictEqual(await this.update(next, "hidden", 150), "nothing", source);
      // The event may hold the object itself, or nothing of it
      const hidden = await Memo.ref("one").get();
      for (const event of [{ object: hidden }, {}]) {
        await this.repository.emit("Updated" as any, { object_id: "one", ...event } as any);
        assert.strictEqual(await next(150), "nothing", source);
      }
      assert.match(JSON.stringify(await this.update(next, "again")), /again/, "readable again");
      iterator.return();
      await this.repository.update({ uuid: "one", name: "first" } as any);
    }
  }

  @test
  async aRemovedRoleStopsTheNextEvent() {
    await this.prepare();
    const ticker: any = new Ticker();
    ticker.authorizeClientEvent = (_event: string, context: any) => !!context.getSession().roles?.includes("admin");
    (useCore().getServices() as any).Ticker = ticker;
    this.service.generateSchema();
    let roles: string[];
    registerUserResolver({ resolve: async () => ({ getUUID: () => "alice", getRoles: () => roles }) as any });
    Memo.role = "admin";
    try {
      const change = {
        ...Object.fromEntries(
          Object.keys(SOURCES).map(name => [name, (next: any, value: string) => this.update(next, value, 150)])
        ),
        ticker: async (next: any, value: string) => {
          const received = next(150);
          await settle();
          ticker.listeners.forEach((listener: any) => listener({ Tick: { name: value } }));
          return received;
        }
      };
      const sources: Record<string, string> = {};
      for (const name of Object.keys(SOURCES)) sources[name] = SOURCES[name].source;
      sources.ticker = "{ TickerEvents { Tick } }";
      for (const [name, source] of Object.entries(sources)) {
        roles = ["admin"];
        clearSessionRoles();
        const context = await this.caller();
        const { next, iterator } = await this.open(source, context);
        await next();
        assert.match(JSON.stringify(await change[name](next, "with")), /with/, name);
        roles = [];
        clearSessionRoles("alice");
        const last = await change[name](next, "without");
        assert.doesNotMatch(JSON.stringify(last), /without/, name);
        iterator.return();
      }
      // A role given after the socket was opened serves the next subscription
      const context = await this.caller();
      roles = [];
      clearSessionRoles();
      assert.strictEqual(await refreshSessionRoles(context).then(r => r!.length), 0);
      roles = ["admin"];
      clearSessionRoles();
      const { next, iterator } = await this.open(sources.ticker, context);
      await next();
      assert.match(JSON.stringify(await change.ticker(next, "given")), /given/);
      iterator.return();
    } finally {
      Memo.role = undefined;
      registerUserResolver(undefined as any);
      clearSessionRoles();
      delete (useCore().getServices() as any).Ticker;
      this.service.generateSchema();
    }
  }

  @test
  async aSlowReadOfTheRolesOnlyDelaysItsSubscriber() {
    await this.prepare();
    let slow: Promise<void> | undefined;
    registerUserResolver({
      resolve: async (id: string) => {
        if (id === "alice") await slow;
        return { getUUID: () => id, getRoles: () => ["admin"] } as any;
      }
    });
    clearSessionRoles();
    Memo.role = "admin";
    try {
      const other = await this.newContext();
      other.newSession();
      other.getSession().login("bob", "test");
      const alice = await this.open(SOURCES.classEvents.source, await this.caller());
      const bob = await this.open(SOURCES.classEvents.source, other);
      await alice.next();
      await bob.next();
      const waiting = alice.next();
      const first = bob.next();
      await settle();
      let release: () => void;
      slow = new Promise(resolve => (release = resolve));
      clearSessionRoles();
      const names = ["one", "two", "three"];
      for (const name of names) {
        await this.repository.emit(
          "Updated" as any,
          { object_id: "one", object: new Memo().load({ uuid: "one", name }) } as any
        );
      }
      assert.match(JSON.stringify(await first), /"one"/);
      assert.match(JSON.stringify(await bob.next()), /"two"/);
      release!();
      assert.match(JSON.stringify(await waiting), /"name":"one"/);
      for (const name of names.slice(1))
        assert.match(JSON.stringify(await alice.next()), new RegExp(`"name":"${name}"`));
      alice.iterator.return();
      bob.iterator.return();
    } finally {
      Memo.role = undefined;
      registerUserResolver(undefined as any);
      clearSessionRoles();
    }
  }

  @test
  async theDeletionIsSentToWhoCouldReadTheObject() {
    const source = '{ MemoEvents(uuid: "one") { Updated Deleted } }';
    for (const name of ["shown", "hidden"]) {
      await this.prepare();
      const context = await this.caller();
      const { next, iterator } = await this.open(source, context);
      await next();
      await this.update(next, name, 150);
      const deleted = next(300);
      await settle();
      await this.repository.delete("one" as any);
      const value = await deleted;
      if (name === "shown") {
        assert.deepStrictEqual(value, { MemoEvents: { Updated: null, Deleted: { object_id: "one" } } });
      } else {
        assert.strictEqual(value, "nothing");
      }
      iterator.return();
    }
  }

  @test
  async aRefusedCallerLearnsNothingOfItsQuery() {
    await this.prepare();
    const context = await this.caller();
    const source = '{ Memos(query: "DELETE WHERE name = 1") { results { uuid } } }';
    assert.strictEqual((await this.open(source, context)).code, "BAD_USER_INPUT");
    const restore = this.refusals(QUERY, context).permission();
    try {
      assert.strictEqual((await this.open(source, context)).code, "PERMISSION_DENIED");
    } finally {
      restore();
    }
  }

  @test
  async clientEventsAreAskedAtEachEvent() {
    await this.prepare();
    const context = await this.caller();
    const ticker = new Ticker();
    (useCore().getServices() as any).Ticker = ticker;
    const store: any = useCore().getModelStore(Memo as any);
    try {
      this.service.generateSchema();
      const tick = async (next: (timeout?: number) => Promise<any>, timeout?: number) => {
        const received = next(timeout);
        await settle();
        ticker.listeners.forEach(listener => listener({ Tick: { n: 1 } }));
        return received;
      };
      const service = await this.open("{ TickerEvents { Tick } }", context);
      await service.next();
      assert.deepStrictEqual(await tick(service.next), { TickerEvents: { Tick: { n: 1 } } });
      ticker.allowed = false;
      assert.strictEqual(await tick(service.next, 150), "nothing");
      const events = await this.open(SOURCES.classEvents.source, context);
      await events.next();
      store.authorizeClientEvent = () => false;
      assert.strictEqual(await this.update(events.next, "silent", 150), "nothing");
    } finally {
      delete (useCore().getServices() as any).Ticker;
    }
  }
}
