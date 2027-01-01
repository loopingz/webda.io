import {
  callOperation,
  MfaRequired,
  registerOperationAuthorizer,
  Session,
  unregisterOperationAuthorizer,
  useApplication,
  useContext,
  useCoreEvents,
  useInstanceStorage,
  useRepository,
  WebdaError
} from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { Note, SyncTest, Tag, UserContext } from "../../test/fixture.js";
import { SyncChange } from "./syncchange.model.js";

const EVENTS = [
  "Webda.OperationRefused",
  "Webda.OperationDisabled",
  "Webda.BeforeOperation",
  "Webda.OperationDryRun",
  "Webda.OperationSuccess",
  "Webda.OperationFailure"
] as const;

/** The operations a DomainService registers for the notes, by method */
const NOTE_OPERATIONS: Record<string, string> = {
  "Note.Create": "modelCreate",
  "Note.Patch": "modelPatch",
  "Note.Update": "modelUpdate",
  "Note.Delete": "modelDelete",
  "Note.Get": "modelGet",
  "Notes.Query": "modelQuery",
  // An action of the model: the sync has no mutation for it
  "Note.Archive": "modelAction"
};

/** A sync asks the rules of the model operations it stands for, and tells how each mutation went */
@suite
class SyncModelOperationsTest extends SyncTest {
  /** What to undo after the test */
  cleanups: (() => void)[] = [];
  /** The events of the model operations, in order */
  events: any[][] = [];

  async beforeEach() {
    await super.beforeEach();
    this.events = [];
    for (const name of EVENTS) {
      this.cleanups.push(
        useCoreEvents(name, (evt: any) => {
          if (evt.operationId.startsWith("Sync.")) return;
          this.events.push([name.substring(6), evt.operationId, evt]);
        })
      );
    }
  }

  async afterEach() {
    this.cleanups.splice(0).forEach(cleanup => cleanup());
    delete useApplication().getConfiguration().parameters.dryRun;
    await super.afterEach();
  }

  /**
   * Register the operations of the notes, as a DomainService does
   * @param extra - what to add to the definition of some of them
   * @param ids - the operations to register
   */
  expose(extra: Record<string, any> = {}, ids: string[] = Object.keys(NOTE_OPERATIONS)): void {
    const operations: any = useInstanceStorage().operations;
    for (const id of ids) {
      operations[id] = {
        id,
        service: "sync",
        method: NOTE_OPERATIONS[id],
        input: "void",
        output: "void",
        dryRun: ["Note.Get", "Notes.Query"].includes(id) ? "execute" : "skip",
        context: { model: Note, pkFields: ["uuid"] },
        ...extra[id]
      };
      this.cleanups.push(() => delete operations[id]);
    }
  }

  /**
   * Register an authorizer for the test
   * @param authorizer - what it answers
   * @param needsInput - whether it reads the input
   * @returns its calls on the model operations: the operation, the probe mode and the input
   */
  authorizer(
    authorizer: (operationId: string, options: any) => true | string | Promise<never>,
    needsInput?: boolean
  ): any[][] {
    const calls: any[][] = [];
    const fn: any = async (_context: any, operationId: string, _operation: any, options: any) => {
      if (operationId.startsWith("Sync.")) return true;
      calls.push([operationId, options.probe, needsInput === false ? undefined : options.input]);
      return authorizer(operationId, options);
    };
    registerOperationAuthorizer(fn, { needsInput });
    this.cleanups.push(() => unregisterOperationAuthorizer(fn));
    return calls;
  }

  /**
   * Call an operation of the sync
   * @param operationId - the operation
   * @param body - its input
   * @param session - the session of the caller
   * @returns the answer
   */
  async call(operationId: string, body: any, session?: Session): Promise<any> {
    const ctx = new UserContext(undefined, body);
    await ctx.init();
    if (session) ctx.setSession(session);
    await callOperation(ctx, operationId);
    return JSON.parse(ctx.getOutput());
  }

  /**
   * A mutation on a note
   * @param op - its kind
   * @param key - the key of the note
   * @param patch - the patch
   * @param baseRev - the revision it was made on
   * @returns the mutation
   */
  mutation(op: string, key: string, patch?: any, baseRev: number = op === "create" ? 0 : 1): any {
    return {
      mutationId: `${op}-${key}-${baseRev}-${JSON.stringify(patch ?? "").length}`,
      ref: { model: "Test/Note", key },
      baseRev,
      op,
      patch: op === "patch" ? { __versioning: 1, ops: patch } : patch
    };
  }

  /**
   * Push mutations
   * @param mutations - the mutations
   * @param session - the session of the caller
   * @returns `ok`, `conflict` or the error code of each, in order
   */
  async push(mutations: any[], session?: Session): Promise<string[]> {
    const { results } = await this.call("Sync.Push", { mutations }, session);
    return results.map((r: any) => r.error?.code ?? r.status);
  }

  /**
   * The events received, without their payload
   * @returns the name and the operation of each
   */
  names(): string[] {
    return this.events.map(([name, operationId]) => `${name} ${operationId}`);
  }

  @test
  async aModelWithoutOperationsIsSyncedAsBefore() {
    const calls = this.authorizer(() => "never");
    const key = "10000000-0000-4000-8000-000000000001";
    assert.deepStrictEqual(await this.push([this.mutation("create", key, { title: "a" })]), ["ok"]);
    assert.deepStrictEqual(await this.push([this.mutation("patch", key, { title: ["a", "b"] })]), ["ok"]);
    const scopes = [{ model: "Test/Note" }];
    assert.strictEqual((await this.call("Sync.Pull", { scopes, cursor: this.cursor() })).upserts.length, 1);
    assert.strictEqual((await this.call("Sync.Snapshot", { scope: scopes[0] })).objects.length, 1);
    assert.deepStrictEqual(await this.push([this.mutation("delete", key, undefined, 2)]), ["ok"]);
    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(this.events, []);
  }

  @test
  async eachMutationIsACallOfItsModelOperation() {
    this.expose();
    const [a, b] = ["20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000002"];
    assert.deepStrictEqual(
      await this.push([
        this.mutation("create", a, { title: "a", password: "secret" }),
        this.mutation("create", b, { title: "b" }),
        this.mutation("patch", a, { title: ["a", "c"] }),
        this.mutation("delete", b)
      ]),
      ["ok", "ok", "ok", "ok"]
    );
    assert.deepStrictEqual(this.names(), [
      "BeforeOperation Note.Create",
      "OperationSuccess Note.Create",
      "BeforeOperation Note.Create",
      "OperationSuccess Note.Create",
      "BeforeOperation Note.Patch",
      "OperationSuccess Note.Patch",
      "BeforeOperation Note.Delete",
      "OperationSuccess Note.Delete"
    ]);
    const [, created, , , , patched, , deleted] = this.events.map(([, , evt]) => evt);
    assert.deepStrictEqual(created.subject, { model: "Test/Note", key: a });
    assert.deepStrictEqual(created.arguments, [{ title: "a", password: "********", uuid: a }]);
    assert.strictEqual(created.context.getExtension("operation"), "Sync.Push");
    assert.strictEqual(typeof created.duration, "number");
    assert.strictEqual(created.dryRun, undefined);
    assert.deepStrictEqual(patched.arguments, [a, { title: "c", _rev: 2 }]);
    assert.deepStrictEqual([deleted.subject, deleted.arguments], [{ model: "Test/Note", key: b }, [b]]);
  }

  @test
  async aMutationThatIsNotAppliedIsAFailureOfItsOperation() {
    this.expose();
    const [mine, theirs, missing] = [
      "21000000-0000-4000-8000-000000000001",
      "21000000-0000-4000-8000-000000000002",
      "21000000-0000-4000-8000-000000000003"
    ];
    await Note.create({ uuid: mine, title: "a", status: "locked" } as any);
    await Note.create({ uuid: theirs, title: "a", owner: "bob" } as any);
    const create = this.mutation("create", missing, { title: "new" });
    assert.deepStrictEqual(await this.push([create]), ["ok"]);
    this.events = [];
    assert.deepStrictEqual(
      await this.push([
        // Already applied: its events were sent
        create,
        this.mutation("create", mine, { title: "again" }),
        this.mutation("create", theirs, { title: "again" }),
        this.mutation("patch", mine, { title: ["a", "b"] }),
        this.mutation("patch", missing, { title: ["new", "b"] }, 7),
        this.mutation("patch", missing, { title: ["new", 5] }),
        this.mutation("delete", theirs),
        // Nothing to delete
        this.mutation("delete", "21000000-0000-4000-8000-000000000009")
      ]),
      ["ok", "conflict", "KEY_IN_USE", "FORBIDDEN", "conflict", "VALIDATION", "NOT_FOUND", "ok"]
    );
    assert.deepStrictEqual(
      this.events.map(([name, id, evt]) => [name, id, evt.error?.constructor.name, evt.error?.message]),
      [
        ["OperationFailure", "Note.Create", "Conflict", "The object changed since the revision of the mutation"],
        ["OperationFailure", "Note.Create", "Conflict", "Key already in use"],
        ["OperationFailure", "Note.Patch", "Forbidden", "Action update not allowed"],
        ["OperationFailure", "Note.Patch", "Conflict", "The object changed since the revision of the mutation"],
        ["OperationFailure", "Note.Patch", "BadRequest", "validation failed: must be string"],
        ["OperationFailure", "Note.Delete", "NotFound", "Object not found"]
      ]
    );
    assert.deepStrictEqual(this.events[2][2].subject, { model: "Test/Note", key: mine });
    assert.strictEqual(this.events[2][2].arguments, undefined);
    // Written but not read by this caller: the object that changed meanwhile is hidden
    const canAct = vi.spyOn(Note, "canAct").mockImplementation((_context, action) => action !== "get" || "hidden");
    this.cleanups.push(() => canAct.mockRestore());
    this.events = [];
    assert.deepStrictEqual(await this.push([this.mutation("patch", theirs, { title: ["a", "b"] }, 4)]), ["NOT_FOUND"]);
    assert.ok(this.events[0][2].error instanceof WebdaError.NotFound);
  }

  @test
  async aRefusedOperationRejectsItsMutationsAndIsAskedOncePerRequest() {
    this.expose();
    const calls = this.authorizer(operationId => (operationId === "Note.Delete" ? "no delete" : true), false);
    const keys = [1, 2, 3].map(i => `30000000-0000-4000-8000-00000000000${i}`);
    for (const uuid of keys) await Note.create({ uuid, title: "a" } as any);
    assert.deepStrictEqual(
      await this.push([
        ...keys.map(key => this.mutation("delete", key)),
        ...keys.map(key => this.mutation("patch", key, { title: ["a", "b"] }))
      ]),
      ["FORBIDDEN", "FORBIDDEN", "FORBIDDEN", "ok", "ok", "ok"]
    );
    assert.strictEqual((await Note.query("")).results.length, 3);
    // Once per operation, for six mutations
    assert.deepStrictEqual(calls, [
      ["Note.Delete", false, undefined],
      ["Note.Patch", false, undefined]
    ]);
    assert.deepStrictEqual(this.names().slice(0, 4), [
      "OperationRefused Note.Delete",
      "OperationFailure Note.Delete",
      "OperationFailure Note.Delete",
      "OperationFailure Note.Delete"
    ]);
    assert.strictEqual(this.events[1][2].error.message, "Note.Delete PermissionDenied");
    assert.deepStrictEqual(this.events[3][2].subject, { model: "Test/Note", key: keys[2] });
    // No authorizer reads the input: the query of a scope is not submitted
    const scopes = [{ model: "Test/Note", query: "title = 'b'" }];
    assert.strictEqual((await this.call("Sync.Pull", { scopes, cursor: this.cursor() })).upserts.length, 3);
    assert.deepStrictEqual(calls.slice(2), [
      ["Notes.Query", false, undefined],
      ["Note.Get", false, undefined]
    ]);
  }

  @test
  async anAuthorizerThatReadsTheInputIsAskedForEachMutation() {
    this.expose();
    const calls = this.authorizer((_id, { probe, input }) => probe || input.title !== "forbidden" || "not that title");
    const [a, b] = ["31000000-0000-4000-8000-000000000001", "31000000-0000-4000-8000-000000000002"];
    await Note.create({ uuid: b, title: "b" } as any);
    assert.deepStrictEqual(
      await this.push([
        this.mutation("create", a, { title: "forbidden" }),
        this.mutation("patch", b, { title: ["b", "forbidden"] }),
        this.mutation("patch", b, { title: ["b", "c"] }),
        this.mutation("delete", b, undefined, 2)
      ]),
      ["FORBIDDEN", "FORBIDDEN", "ok", "ok"]
    );
    assert.deepStrictEqual(calls, [
      ["Note.Create", true, undefined],
      ["Note.Create", false, { title: "forbidden", uuid: a }],
      ["Note.Patch", true, undefined],
      ["Note.Patch", false, { title: "forbidden", _rev: 2, uuid: b }],
      ["Note.Patch", false, { title: "c", _rev: 2, uuid: b }],
      ["Note.Delete", true, undefined],
      ["Note.Delete", false, { uuid: b }]
    ]);
    assert.deepStrictEqual(this.names(), [
      "OperationRefused Note.Create",
      "OperationFailure Note.Create",
      "OperationRefused Note.Patch",
      "OperationFailure Note.Patch",
      "BeforeOperation Note.Patch",
      "OperationSuccess Note.Patch",
      "BeforeOperation Note.Delete",
      "OperationSuccess Note.Delete"
    ]);
    assert.deepStrictEqual(this.events[1][2].arguments, [{ title: "forbidden", uuid: a }]);
  }

  @test
  async permissionScopeAndSecondFactorOfTheOperationApply() {
    this.expose({
      "Note.Create": { permission: "roles CONTAINS 'writer'" },
      "Note.Delete": { maxMfaAge: "5m" }
    });
    const key = "32000000-0000-4000-8000-000000000001";
    const session = new Session();
    assert.deepStrictEqual(await this.push([this.mutation("create", key, { title: "a" })], session), ["FORBIDDEN"]);
    session.roles = ["writer"];
    assert.deepStrictEqual(await this.push([this.mutation("create", key, { title: "a" })], session), ["ok"]);
    this.events = [];
    const { results } = await this.call("Sync.Push", { mutations: [this.mutation("delete", key)] }, session);
    assert.deepStrictEqual(results[0].error, {
      code: "FORBIDDEN",
      message: "Note.Delete requires a login with a second factor"
    });
    assert.deepStrictEqual(this.names(), ["OperationRefused Note.Delete", "OperationFailure Note.Delete"]);
    assert.ok(this.events[1][2].error instanceof WebdaError.Unauthorized);
    // A token whose scope does not cover the operation
    const { scopeAuthorizer } = await import("@webda/core");
    registerOperationAuthorizer(scopeAuthorizer);
    this.cleanups.push(() => unregisterOperationAuthorizer(scopeAuthorizer));
    session.scopes = ["Sync.Push", "Note.Create"];
    assert.deepStrictEqual(
      await this.push(
        [
          this.mutation("patch", key, { title: ["a", "b"] }),
          this.mutation("create", `${key}2`.slice(1), { title: "c" })
        ],
        session
      ),
      ["FORBIDDEN", "ok"]
    );
  }

  @test
  async aDisabledOperationIsNotAvailable() {
    this.expose({ "Note.Patch": { featureFlag: "off" }, "Notes.Query": { featureFlag: "off" } });
    const calls = this.authorizer(() => true);
    const key = "33000000-0000-4000-8000-000000000001";
    await Note.create({ uuid: key, title: "a" } as any);
    const patch = this.mutation("patch", key, { title: ["a", "b"] });
    const { results } = await this.call("Sync.Push", { mutations: [patch, { ...patch, mutationId: "second" }] });
    assert.deepStrictEqual(
      results.map((r: any) => r.error),
      Array(2).fill({ code: "FORBIDDEN", message: "Operation patch is not available on Test/Note" })
    );
    // Reported once for the request, and not as a failure: the authorizers are not asked
    assert.deepStrictEqual(this.names(), ["OperationDisabled Note.Patch"]);
    assert.strictEqual(this.events[0][2].flag, "off");
    assert.deepStrictEqual(calls, []);
    this.events = [];
    const scopes = [{ model: "Test/Note" }];
    await assert.rejects(
      () => this.call("Sync.Pull", { scopes, cursor: this.cursor() }),
      (err: any) => err instanceof WebdaError.NotFound && err.message === "Notes.Query Unknown"
    );
    await assert.rejects(() => this.call("Sync.Snapshot", { scope: scopes[0] }), WebdaError.NotFound);
    assert.deepStrictEqual(this.names(), ["OperationDisabled Notes.Query", "OperationDisabled Notes.Query"]);
  }

  @test
  async anOperationThatRunsDryAppliesNothing() {
    this.expose();
    useApplication().getConfiguration().parameters.dryRun = { enforce: ["Note.Delete", "Note.Create"] };
    const [a, b] = ["34000000-0000-4000-8000-000000000001", "34000000-0000-4000-8000-000000000002"];
    await Note.create({ uuid: a, title: "a", owner: "bob" } as any);
    await Note.create({ uuid: b, title: "b" } as any);
    const log = vi.spyOn(this.sync as any, "log");
    this.cleanups.push(() => log.mockRestore());
    const { results } = await this.call("Sync.Push", {
      mutations: [
        // The checks of the real call come first
        this.mutation("delete", a),
        this.mutation("delete", b),
        this.mutation("create", "34000000-0000-4000-8000-000000000003", { title: "c", token: "t" }),
        this.mutation("patch", b, { title: ["b", "c"] })
      ]
    });
    assert.deepStrictEqual(
      results.map((r: any) => r.error?.code ?? r.status),
      ["NOT_FOUND", "DRY_RUN", "DRY_RUN", "ok"]
    );
    assert.strictEqual(results[1].error.message, "Note.Delete runs dry: the change is not applied");
    assert.strictEqual((await Note.query("")).results.length, 2);
    assert.deepStrictEqual(this.names(), [
      "OperationFailure Note.Delete",
      "BeforeOperation Note.Delete",
      "OperationDryRun Note.Delete",
      "OperationSuccess Note.Delete",
      "BeforeOperation Note.Create",
      "OperationDryRun Note.Create",
      "OperationSuccess Note.Create",
      "BeforeOperation Note.Patch",
      "OperationSuccess Note.Patch"
    ]);
    const [, before, dry, success, , created] = this.events.map(([, , evt]) => evt);
    assert.strictEqual(before.dryRun, true);
    assert.deepStrictEqual([dry.arguments, dry.subject], [[b], { model: "Test/Note", key: b }]);
    assert.deepStrictEqual([success.dryRun, success.arguments], [true, [b]]);
    assert.strictEqual(created.arguments[0].token, "********");
    assert.ok(log.mock.calls.some(([level, message]) => level === "INFO" && message === "DRY RUN Note.Delete"));
  }

  @test
  async aListenerOfBeforeOperationRefusesAMutation() {
    this.expose({}, ["Note.Create", "Note.Update"]);
    this.cleanups.push(
      useCoreEvents("Webda.BeforeOperation", evt => {
        if (evt.operationId === "Note.Update") throw new WebdaError.Forbidden("quota");
      })
    );
    const key = "35000000-0000-4000-8000-000000000001";
    const { results } = await this.call("Sync.Push", {
      mutations: [
        this.mutation("create", key, { title: "a" }),
        // A model without a Patch operation: its patch is an Update
        this.mutation("patch", key, { title: ["a", "b"] }),
        // The service that exposes the model offers no Delete: neither does the sync
        this.mutation("delete", key)
      ]
    });
    assert.deepStrictEqual(
      results.map((r: any) => r.error ?? r.status),
      [
        "ok",
        { code: "FORBIDDEN", message: "quota" },
        { code: "FORBIDDEN", message: "Operation delete is not available on Test/Note" }
      ]
    );
    assert.strictEqual((await Note.query("")).results.length, 1);
    assert.deepStrictEqual(this.names(), [
      "BeforeOperation Note.Create",
      "OperationSuccess Note.Create",
      "BeforeOperation Note.Update",
      "OperationFailure Note.Update"
    ]);
    assert.strictEqual(this.events[3][2].error.message, "quota");
  }

  @test
  async aCallerAskedToComeBackKeepsItsMutations() {
    this.expose();
    let thrown: Record<string, Error> = { "Note.Patch": new WebdaError.TooManyRequests("Access temporarily blocked") };
    let retryAfter: string | undefined;
    this.authorizer(operationId => {
      if (!thrown[operationId]) return true;
      // As fail2ban does for a ban that ends
      if (retryAfter) useContext().setHeader("Retry-After", retryAfter);
      throw thrown[operationId];
    }, false);
    const keys = [1, 2].map(i => `36000000-0000-4000-8000-00000000000${i}`);
    for (const uuid of keys) await Note.create({ uuid, title: "a" } as any);
    const patches = () => keys.map(key => this.mutation("patch", key, { title: ["a", "b"] }));
    // The ban is not a refusal of the change: the first one can be sent again, the next ones have no result
    let { results } = await this.call("Sync.Push", { mutations: [...patches(), this.mutation("delete", keys[0])] });
    assert.deepStrictEqual(results, [
      {
        mutationId: patches()[0].mutationId,
        status: "rejected",
        error: { code: "BUSY", message: "Access temporarily blocked", refused: true }
      }
    ]);
    // The delay of the refusal is the one the client waits
    retryAfter = "120";
    ({ results } = await this.call("Sync.Push", { mutations: patches() }));
    assert.deepStrictEqual(
      results.map((r: any) => r.error),
      [{ code: "BUSY", message: "Access temporarily blocked", refused: true, retryAfter: 120 }]
    );
    retryAfter = undefined;
    this.events.length = 0;
    ({ results } = await this.call("Sync.Push", { mutations: [patches()[0]] }));
    assert.deepStrictEqual(this.names(), ["OperationRefused Note.Patch", "OperationFailure Note.Patch"]);
    assert.ok(this.events[1][2].error instanceof WebdaError.TooManyRequests);
    // Any other error an authorizer throws keeps its message
    thrown = { "Note.Patch": new WebdaError.Forbidden("Read-only until Monday") };
    ({ results } = await this.call("Sync.Push", { mutations: patches() }));
    assert.deepStrictEqual(
      results.map((r: any) => r.error),
      Array(2).fill({ code: "FORBIDDEN", message: "Read-only until Monday" })
    );
    // A read fails with the error of the ban
    thrown = { "Notes.Query": new WebdaError.TooManyRequests("Access temporarily blocked") };
    const scopes = [{ model: "Test/Note" }];
    await assert.rejects(
      () => this.call("Sync.Pull", { scopes, cursor: this.cursor() }),
      (err: any) => err instanceof WebdaError.TooManyRequests
    );
    // Asked by a listener, right before the write
    thrown = {};
    this.cleanups.push(
      useCoreEvents("Webda.BeforeOperation", evt => {
        if (evt.operationId === "Note.Patch") throw new WebdaError.TooManyRequests("Later");
      })
    );
    ({ results } = await this.call("Sync.Push", { mutations: patches() }));
    assert.deepStrictEqual(
      results.map((r: any) => r.error),
      [{ code: "BUSY", message: "Later", refused: true }]
    );
    assert.deepStrictEqual((await Note.query("")).results.map(note => note.title).sort(), ["a", "a"]);
  }

  @test
  async aWatchAsksTheReadOperationsOfItsModels() {
    this.expose();
    let refuse = "Notes.Query";
    const calls = this.authorizer(operationId => operationId !== refuse || "refused", false);
    const watch = async () => {
      const hints = await this.sync.watch([{ model: "Test/Note" }]);
      this.sync.getParameters().watchKeepAlive = 5;
      try {
        return await hints.next();
      } finally {
        await hints.return(undefined);
      }
    };
    await assert.rejects(watch, (err: any) => err.message === "Notes.Query PermissionDenied");
    assert.deepStrictEqual(this.names(), ["OperationRefused Notes.Query", "OperationFailure Notes.Query"]);
    refuse = "";
    assert.strictEqual((await watch()).value.heartbeat, true);
    assert.deepStrictEqual(calls, [
      ["Notes.Query", false, undefined],
      ["Notes.Query", false, undefined],
      ["Note.Get", false, undefined]
    ]);
  }

  @test
  async aWatchIsRefusedAsACallThenAsksItsModelsAtEachRenewal() {
    this.expose();
    let refuse = "Notes.Query";
    const early = this.authorizer(
      (operationId, { renewal }) => (renewal && operationId === refuse ? "lost" : true),
      false
    );
    const reading = this.authorizer((operationId, { probe, renewal, input }) => {
      if (renewal) reading.push([operationId, "renewal", input]);
      return probe || operationId !== refuse || "refused";
    });
    this.sync.getParameters().watchKeepAlive = 5;
    /**
     * Watch as a transport does, until the first hint
     * @returns whether the stream was given, and how its authorization is renewed
     */
    const watch = async () => {
      // No service exposes the tags: nothing is asked for them
      const scopes = [{ model: "Test/Note", query: "title = 'a'" }, { model: "Test/Tag" }];
      const ctx = new UserContext(undefined, { scopes });
      await ctx.init();
      let renew: (() => Promise<void>) | undefined;
      (ctx as any).write = () => {
        renew = ctx.getExtension("operationRenewal");
        throw new Error("client gone");
      };
      const error = await callOperation(ctx, "Sync.Watch").catch(err => err);
      return { error, streaming: ctx.getExtension("operationStreaming") === true, renew: renew! };
    };
    // Refused before the method gives its stream: a transport answers it as the error of the call
    const refused = await watch();
    assert.strictEqual(refused.error.message, "Notes.Query PermissionDenied");
    assert.strictEqual(refused.streaming, false);
    assert.deepStrictEqual(this.names(), ["OperationRefused Notes.Query", "OperationFailure Notes.Query"]);
    refuse = "";
    this.events = [];
    early.length = 0;
    reading.length = 0;
    const { error, streaming, renew } = await watch();
    assert.strictEqual(error.message, "client gone");
    assert.strictEqual(streaming, true);
    const opened = early.length;
    // Each renewal of the stream asks the reads of its models again, without the events of a call
    await renew();
    assert.deepStrictEqual(early.slice(opened), [
      ["Notes.Query", false, undefined],
      ["Note.Get", false, undefined]
    ]);
    assert.deepStrictEqual(
      reading.filter(([, probe]) => probe === "renewal"),
      [["Notes.Query", "renewal", { query: "title = 'a'" }]]
    );
    for (refuse of ["Notes.Query", "Note.Get"]) {
      await assert.rejects(renew, (err: any) => err.message === `${refuse} PermissionDenied`);
    }
    assert.deepStrictEqual(this.names(), []);
  }

  @test
  async aReadAsksGetAndQueryOfEachModel() {
    this.expose();
    let refuse: string | undefined;
    let fail: Error | undefined = undefined;
    const exact = this.authorizer(operationId => {
      if (fail) throw fail;
      return operationId !== refuse || "refused";
    }, false);
    const reading = this.authorizer((operationId, { probe, input }) => probe || input.query !== "title = 'no'" || "no");
    await Note.create({ title: "a" } as any);
    await Tag.create({ name: "t" } as any);
    const scopes = [{ model: "Test/Note", query: "title = 'a'" }, { model: "Test/Note" }, { model: "Test/Tag" }];
    const pull = () => this.call("Sync.Pull", { scopes, cursor: this.cursor() });
    const snapshot = (scope: any = scopes[0]) => this.call("Sync.Snapshot", { scope });
    assert.strictEqual((await pull()).upserts.length, 2);
    // Once per operation whatever the scopes, and nothing for a model without operations
    assert.deepStrictEqual(exact, [
      ["Notes.Query", false, undefined],
      ["Note.Get", false, undefined]
    ]);
    // The query of each scope, and no key
    assert.deepStrictEqual(reading, [
      ["Notes.Query", true, undefined],
      ["Notes.Query", false, { query: "title = 'a'" }],
      ["Note.Get", true, undefined],
      ["Notes.Query", false, { query: "" }]
    ]);
    assert.strictEqual((await snapshot()).objects.length, 1);
    // A read that succeeds is not a call of the model operations
    assert.deepStrictEqual(this.events, []);
    const refused = (operationId: string) => (err: any) =>
      err instanceof WebdaError.Forbidden && err.message === `${operationId} PermissionDenied`;
    for (refuse of ["Notes.Query", "Note.Get"]) {
      this.events = [];
      await assert.rejects(pull, refused(refuse));
      await assert.rejects(snapshot, refused(refuse));
      assert.deepStrictEqual(
        this.names(),
        Array(2)
          .fill([`OperationRefused ${refuse}`, `OperationFailure ${refuse}`])
          .flat()
      );
      assert.strictEqual(this.events[1][2].duration, 0);
    }
    refuse = undefined;
    this.events = [];
    await assert.rejects(() => snapshot({ model: "Test/Note", query: "title = 'no'" }), refused("Notes.Query"));
    assert.deepStrictEqual(this.names(), ["OperationRefused Notes.Query", "OperationFailure Notes.Query"]);
    // The model without operations is still read
    assert.strictEqual((await snapshot(scopes[2])).objects.length, 1);
    // The second factor is told apart
    useInstanceStorage().operations["Note.Get"].maxMfaAge = "5m";
    const session = new Session();
    session.userId = "alice";
    await assert.rejects(() => this.call("Sync.Snapshot", { scope: scopes[1] }, session), MfaRequired);
    delete useInstanceStorage().operations["Note.Get"].maxMfaAge;
    // An authorizer that fails refuses
    fail = new Error("broken");
    await assert.rejects(pull, refused("Notes.Query"));
  }

  @test
  async aPushOfManyMutationsReadsTheStoresAsBefore() {
    const count = 30;
    const keys = (run: number) =>
      [...Array(count).keys()].map(i => `4${run}000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`);
    const mutations = (run: number) => [
      ...keys(run).map(key => this.mutation("create", key, { title: "a" })),
      ...keys(run).map(key => this.mutation("patch", key, { title: ["a", "b"] })),
      ...keys(run).map(key => this.mutation("delete", key, undefined, 2))
    ];
    const methods = ["get", "query", "create", "patch", "update", "delete", "exists", "incrementAttributes"];
    const measure = async (run: number) => {
      const calls: Record<string, number> = {};
      const spies = [useRepository(Note), useRepository(SyncChange)].flatMap((repo: any) =>
        methods
          .filter(method => typeof repo[method] === "function")
          .map(method => {
            const original = repo[method];
            repo[method] = function counted(...args: any[]) {
              calls[method] = (calls[method] ?? 0) + 1;
              return original.apply(this, args);
            };
            return () => (repo[method] = original);
          })
      );
      try {
        assert.deepStrictEqual(await this.push(mutations(run)), Array(count * 3).fill("ok"));
      } finally {
        spies.forEach(restore => restore());
      }
      return calls;
    };
    const before = await measure(1);
    this.expose();
    const exact = this.authorizer(() => true, false);
    const withRules = await measure(2);
    assert.ok(before.get > 0 && before.query > 0, JSON.stringify(before));
    assert.deepStrictEqual(withRules, before);
    // What does not depend on the input is asked once per operation, not per mutation
    assert.deepStrictEqual(
      exact.map(([operationId]) => operationId),
      ["Note.Create", "Note.Patch", "Note.Delete"]
    );
    const reading = this.authorizer(() => true);
    assert.deepStrictEqual(await measure(3), before);
    assert.strictEqual(reading.filter(([, probe]) => probe).length, 3);
    assert.strictEqual(reading.filter(([, probe]) => !probe).length, count * 3);
    assert.strictEqual(this.events.filter(([name]) => name === "OperationSuccess").length, count * 6);
  }
}
