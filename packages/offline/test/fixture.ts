import { callOperation, CoreModel, OperationContext, useCore } from "@webda/core";
import { WEBDA_PRIMARY_KEY } from "@webda/models";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { SyncChange } from "../src/server/syncchange.model.js";
import { SyncService, SyncServiceParameters } from "../src/server/sync.service.js";
import type { Syncable } from "../src/server/syncable.js";

/**
 * Synced test model: readable and writable by its owner, or by anyone when it has no owner
 */
export class Note extends CoreModel implements Syncable {
  /**
   * Title
   */
  title: string;
  /**
   * Owner
   */
  owner?: string;
  /**
   * Status
   */
  status?: string;
  /**
   * Body
   */
  body?: string;
  /**
   * Markdown source
   */
  summary?: string;
  /**
   * Rich text
   */
  content?: string;
  /**
   * Count
   */
  count?: number;
  /**
   * Tags
   */
  tags?: string[];
  /**
   * Due
   */
  due?: Date;
  /**
   * Related note
   */
  related?: string;
  /**
   * Rev
   * @readOnly
   */
  _rev?: number;

  /**
   * Check whether act
   * @param context - the caller
   * @param action - the action
   * @param object - the object
   * @returns true or the refusal reason
   */
  static canAct(context: any, action: string, object?: Note): true | string {
    // A locked note stays readable but nobody writes it: refusals are Forbidden, not NotFound
    if (object?.status === "locked" && action !== "get") return "locked";
    if (!object?.owner) return true;
    return object.owner === context?.getCurrentUserId?.() ? true : "not the owner";
  }

  /**
   * What the read permission needs
   * @returns the attribute names
   */
  getTombstoneAttributes(): string[] {
    return ["owner", "status"];
  }
}

/**
 * Synced model with a composite primary key, open to everyone
 */
export class Member extends CoreModel implements Syncable {
  /**
   * [webda primary key]
   */
  [WEBDA_PRIMARY_KEY] = ["org", "user"] as const;
  /**
   * Org
   */
  org: string;
  /**
   * User
   */
  user: string;
  /**
   * Role
   */
  role?: string;
  /**
   * Rev
   * @readOnly
   */
  _rev?: number;

  /**
   * Check whether act
   * @returns true
   */
  static canAct(): true {
    return true;
  }

  /**
   * The read permission needs nothing
   * @returns an empty list
   */
  getTombstoneAttributes(): string[] {
    return [];
  }
}

/**
 * Second synced model, without a JSON schema, open to everyone
 */
export class Tag extends CoreModel implements Syncable {
  /**
   * Name
   */
  name: string;
  /**
   * Rev
   * @readOnly
   */
  _rev?: number;

  /**
   * Check whether act
   * @returns true
   */
  static canAct(): true {
    return true;
  }

  /**
   * The read permission needs nothing
   * @returns an empty list
   */
  getTombstoneAttributes(): string[] {
    return [];
  }
}

export const NOTE_SCHEMA = {
  type: "object",
  properties: {
    uuid: { type: "string" },
    title: { type: "string" },
    owner: { type: "string" },
    status: { type: "string" },
    // Plain text, never rendered as HTML: kept as the client sent it (`@sanitize none`)
    body: { type: "string", "x-webda-sanitize": "none" },
    summary: { type: "string", "x-webda-sanitize": "markdown" },
    content: { type: "string", "x-webda-sanitize": "html" },
    count: { type: "number" },
    tags: { type: "array", items: { type: "string" } },
    due: { type: "string", format: "date-time" },
    related: { type: "string" },
    _rev: { type: "number" }
  },
  required: ["title"]
};

/**
 * Operation context with a stubbed user and a JSON body
 */
export class UserContext extends OperationContext {
  /**
   * Create a new UserContext instance
   * @param userId - the userId
   * @param body - the body
   */
  constructor(
    protected userId?: string,
    protected body?: any
  ) {
    super();
  }
  /**
   * Get the current user ID
   * @returns the result
   */
  getCurrentUserId(): any {
    return this.userId;
  }
  /**
   * Get the raw input as string
   * @returns the result
   */
  async getRawInputAsString(): Promise<string> {
    return this.body === undefined ? "" : JSON.stringify(this.body);
  }
  /**
   * Get the raw input
   * @returns the result
   */
  async getRawInput(): Promise<Buffer> {
    return Buffer.from(await this.getRawInputAsString());
  }
}

/**
 * Base test: SyncService, SyncChange and Note from sources
 */
export class SyncTest extends WebdaApplicationTest {
  /**
   * Perform tweak app
   * @param app - the test application
   */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    app.addModel("Webda/SyncChange", SyncChange, app.getModel("Webda/SyncChange").Metadata);
    (SyncChange as any).registerSerializer(true, "Webda/SyncChange");
    app.getSchemas()["Test/Note"] = <any>NOTE_SCHEMA;
    app.addModel("Test/Note", Note, {
      Identifier: "Test/Note",
      Ancestors: [],
      Subclasses: [],
      Relations: { links: [{ attribute: "related", model: "Test/Note", type: "LINK" }] },
      PrimaryKey: ["uuid"],
      Events: [],
      Schemas: {
        Input: <any>NOTE_SCHEMA,
        Output: <any>NOTE_SCHEMA,
        // What the compiler generates for `@serverOnly`
        ServerOnly: <any>{ properties: { __secret: { serverOnly: true }, __private: { serverOnly: true } } }
      },
      Actions: {},
      Import: "",
      Plural: "Notes",
      Reflection: {}
    } as any);
    (Note as any).registerSerializer(true, "Test/Note");
    app.addModel("Test/Tag", Tag, {
      Identifier: "Test/Tag",
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      PrimaryKey: ["uuid"],
      Events: [],
      Schemas: {},
      Actions: {},
      Import: "",
      Plural: "Tags",
      Reflection: {}
    } as any);
    (Tag as any).registerSerializer(true, "Test/Tag");
    app.addModel("Test/Member", Member, {
      Identifier: "Test/Member",
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      PrimaryKey: ["org", "user"],
      Events: [],
      Schemas: {},
      Actions: {},
      Import: "",
      Plural: "Members",
      Reflection: {}
    } as any);
    (Member as any).registerSerializer(true, "Test/Member");
    (SyncService as any).createConfiguration = (params: any = {}) => new SyncServiceParameters().load(params);
    app.addModda("Webda/SyncService", SyncService);
  }

  /**
   * Get sync
   * @returns the result
   */
  get sync(): SyncService {
    return useCore().getService<SyncService>("sync");
  }

  /**
   * Call an operation
   * @param operationId - the operation id
   * @param body - the JSON body
   * @param userId - the caller
   * @returns the parsed output
   */
  async op(operationId: string, body: any = {}, userId?: string): Promise<any> {
    const ctx = new UserContext(userId, body);
    await ctx.init();
    await callOperation(ctx, operationId);
    const out = ctx.getOutput();
    return typeof out === "string" && out ? JSON.parse(out) : out;
  }

  /**
   * A cursor of a client that resynced a while ago
   * @param ago - milliseconds
   * @returns the cursor
   */
  cursor(ago: number = 1000): string {
    const seq = this.sync.seqAt(Date.now() - ago);
    return `${seq}~${seq}`;
  }

  /**
   * Return every change-log entry, oldest first
   * @returns every change-log entry, oldest first
   */
  async changes(): Promise<SyncChange[]> {
    return (await SyncChange.query("ORDER BY seq ASC LIMIT 1000")).results;
  }

  /**
   * Perform after each
   */
  async afterEach() {
    for (const note of (await Note.query("")).results) await note.delete();
    for (const tag of (await Tag.query("")).results) await tag.delete();
    for (const member of (await Member.query("")).results) await member.delete();
    for (const change of await this.changes()) await change.delete();
    await super.afterEach();
  }
}
