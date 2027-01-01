import {
  callOperation,
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  useApplication,
  useCoreEvents,
  useInstanceStorage
} from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Note, SyncTest, UserContext } from "../../test/fixture.js";

const EVENTS = [
  "Webda.OperationRefused",
  "Webda.OperationDisabled",
  "Webda.BeforeOperation",
  "Webda.OperationDryRun",
  "Webda.OperationSuccess",
  "Webda.OperationFailure"
] as const;

/** What is compared of an event of a model operation */
type Seen = {
  name: string;
  operationId: string;
  /** Of a success: the model, and whether the key is the one of the object of the call */
  subject?: string;
  /** Of a success: the attributes the arguments hold, whatever their shape */
  attributes?: Record<string, unknown>;
  /** Of a failure: the class and the message of the error */
  error?: string;
};

/**
 * A mutation of a sync and the call of the model operation it stands for tell the same thing to the listeners of the
 * operation events: the operations are the ones a `DomainService` registers, called as a transport calls them
 */
@suite
class SyncParityTest extends SyncTest {
  /**
   * The notes are exposed by a DomainService
   * @returns the configuration
   */
  getTestConfiguration(): any {
    const config: any = super.getTestConfiguration();
    config.services.Domain = { type: "Webda/DomainService", models: ["Test/Note"] };
    return config;
  }

  /**
   * Run a call and keep the events of the model operations
   * @param key - the key of the object of the call
   * @param run - the call
   * @returns what is compared of the events, in order
   */
  async events(key: string | (() => string), run: () => Promise<unknown>): Promise<Seen[]> {
    const events: [string, any][] = [];
    const offs = EVENTS.map(name =>
      useCoreEvents(name, (evt: any) => {
        if (!evt.operationId.startsWith("Sync.")) events.push([name.substring(6), evt]);
      })
    );
    try {
      await run().catch(() => {});
    } finally {
      offs.forEach(off => off());
    }
    const expected = typeof key === "string" ? key : key();
    return events.map(([name, evt]) => {
      const seen: Seen = { name, operationId: evt.operationId };
      if (name === "OperationSuccess") {
        seen.subject = `${evt.subject.model} ${evt.subject.key === expected ? "<key>" : evt.subject.key}`;
        seen.attributes = this.attributes(evt.operationId, evt.arguments);
      }
      if (name === "OperationFailure") seen.error = `${evt.error.constructor.name}: ${evt.error.message}`;
      return seen;
    });
  }

  /**
   * The attributes the arguments of a model operation hold
   *
   * A call gives one argument per property of the input schema of the operation, in order. A mutation gives the
   * objects it writes: the input of a create, the key then the attributes of a patch, the key of a delete. The key
   * and the revision a sync writes are left out.
   * @param operationId - the model operation
   * @param args - the arguments of its event
   * @returns the attributes that have a value
   */
  attributes(operationId: string, args: unknown[]): Record<string, unknown> {
    const schema: any = useApplication().getSchema(useInstanceStorage().operations![operationId].input);
    const names = Object.keys(schema.properties);
    const entries = args.some(arg => arg && typeof arg === "object")
      ? args.flatMap(arg => (arg && typeof arg === "object" ? Object.entries(arg) : []))
      : names.map((name, i) => [name, args[i]]);
    return Object.fromEntries(
      entries.filter(([name, value]) => name !== "uuid" && name !== "_rev" && (value ?? undefined) !== undefined)
    );
  }

  /**
   * Call an operation as a transport does
   * @param operationId - the operation
   * @param body - its input
   * @returns its answer
   */
  async call(operationId: string, body: any): Promise<any> {
    const ctx = new UserContext(undefined, body);
    await ctx.init();
    await callOperation(ctx, operationId);
    const output = ctx.getOutput();
    return output ? JSON.parse(output) : undefined;
  }

  /**
   * Push one mutation on a note
   * @param op - its kind
   * @param key - the key of the note
   * @param patch - the object of a create, the changes of a patch
   * @param baseRev - the revision it was made on
   * @returns the result of the mutation
   */
  async push(op: string, key: string, patch?: any, baseRev: number = 0): Promise<any> {
    const mutation = {
      mutationId: `${op}-${key}-${baseRev}`,
      ref: { model: "Test/Note", key },
      baseRev,
      op,
      patch: op === "patch" ? { __versioning: 1, ops: patch } : patch
    };
    return (await this.call("Sync.Push", { mutations: [mutation] })).results[0];
  }

  @test
  async aMutationTellsWhatTheCallOfItsOperationTells() {
    const synced = "50000000-0000-4000-8000-000000000001";
    // The key of a call is the one the server gives, the one of a mutation the one the client chose
    let called = "";
    const create = { title: "a", count: 2 };
    const created = await this.events(
      () => called,
      async () => {
        called = (await this.call("Note.Create", create)).uuid;
      }
    );
    assert.deepStrictEqual(created, [
      { name: "BeforeOperation", operationId: "Note.Create" },
      { name: "OperationSuccess", operationId: "Note.Create", subject: "Test/Note <key>", attributes: create }
    ]);
    assert.deepStrictEqual(await this.events(synced, () => this.push("create", synced, create)), created);

    const patched = await this.events(called, () => this.call("Note.Patch", { uuid: called, title: "b" }));
    assert.deepStrictEqual(patched, [
      { name: "BeforeOperation", operationId: "Note.Patch" },
      { name: "OperationSuccess", operationId: "Note.Patch", subject: "Test/Note <key>", attributes: { title: "b" } }
    ]);
    assert.deepStrictEqual(
      await this.events(synced, () => this.push("patch", synced, { title: ["a", "b"] }, 1)),
      patched
    );

    const deleted = await this.events(called, () => this.call("Note.Delete", { uuid: called }));
    assert.deepStrictEqual(deleted, [
      { name: "BeforeOperation", operationId: "Note.Delete" },
      { name: "OperationSuccess", operationId: "Note.Delete", subject: "Test/Note <key>", attributes: {} }
    ]);
    assert.deepStrictEqual(await this.events(synced, () => this.push("delete", synced, undefined, 2)), deleted);
    assert.strictEqual((await Note.query("")).results.length, 0);
  }

  @test
  async aRefusedMutationTellsWhatTheRefusedCallTells() {
    const [called, synced] = ["51000000-0000-4000-8000-000000000001", "51000000-0000-4000-8000-000000000002"];
    for (const uuid of [called, synced]) await Note.create({ uuid, title: "a" } as any);
    const authorizer: any = async (_context: unknown, id: string) => !id.startsWith("Note.") || "refused";
    registerOperationAuthorizer(authorizer, { needsInput: false });
    try {
      const calls: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
        ["Note.Create", () => this.call("Note.Create", { title: "b" }), () => this.push("create", `${synced}9`, {})],
        [
          "Note.Patch",
          () => this.call("Note.Patch", { uuid: called, title: "b" }),
          () => this.push("patch", synced, { title: ["a", "b"] }, 1)
        ],
        ["Note.Delete", () => this.call("Note.Delete", { uuid: called }), () => this.push("delete", synced, null, 1)]
      ];
      for (const [operationId, call, push] of calls) {
        const refused = await this.events(called, call);
        assert.deepStrictEqual(refused, [
          { name: "OperationRefused", operationId },
          { name: "OperationFailure", operationId, error: `Forbidden: ${operationId} PermissionDenied` }
        ]);
        assert.deepStrictEqual(await this.events(synced, push), refused);
      }
    } finally {
      unregisterOperationAuthorizer(authorizer);
    }
    // Refused by the rule of the model: the same failure. A call reads its object after the listeners of
    // `Webda.BeforeOperation`, a mutation before them
    for (const uuid of [called, synced]) await (await Note.ref(uuid).get()).patch({ status: "locked" } as any);
    const failure = {
      name: "OperationFailure",
      operationId: "Note.Patch",
      error: "Forbidden: Action update not allowed"
    };
    assert.deepStrictEqual(await this.events(called, () => this.call("Note.Patch", { uuid: called, title: "b" })), [
      { name: "BeforeOperation", operationId: "Note.Patch" },
      failure
    ]);
    assert.deepStrictEqual(await this.events(synced, () => this.push("patch", synced, { title: ["a", "b"] }, 2)), [
      failure
    ]);
    assert.deepStrictEqual((await Note.query("")).results.map(note => note.title).sort(), ["a", "a"]);
  }
}
