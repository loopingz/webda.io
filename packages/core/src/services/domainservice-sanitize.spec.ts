import { suite, test } from "@webda/test";
import * as assert from "assert";
import { MemoryRepository, registerRepository, UuidModel } from "@webda/models";
import { WebdaApplicationTest } from "../test/index.js";
import { RESTOperationsTransport, RESTOperationsTransportParameters } from "../rest/restoperationstransport.service.js";
import { Router, RouterParameters } from "../rest/router.service.js";
import { useRouter } from "../rest/hooks.js";
import { WebContext } from "../contexts/webcontext.js";
import { HttpContext, HttpMethodType } from "../contexts/httpcontext.js";
import { runWithContext } from "../contexts/execution.js";
import { SimpleOperationContext } from "../contexts/simplecontext.js";
import {
  getModelSanitizeModes,
  getSanitizeMode,
  getSanitizeModes,
  isUnsafeKey,
  sanitizeInput,
  sanitizeString,
  sanitizeMarkdown,
  SanitizerUnavailable,
  SANITIZE_DEEP,
  SANITIZE_KEYWORD
} from "../contexts/sanitize.js";
import { callOperation, readOperationBody, registerOperation } from "../core/operations.js";
import { AndExpression, BooleanExpression, QueryValidator } from "@webda/ql";
import { keepNestedProtected, removeRedeclaredServerOnly } from "../models/visibility.js";
import { queryModelWithPermissions, sanitizeQueryLiterals } from "../models/permissions.js";
import { useApplication } from "../application/hooks.js";
import { useDynamicService } from "../core/hooks.js";
import { useCoreEvents } from "../events/events.js";
import type { Application } from "../application/application.js";
import type { IOperationContext } from "../contexts/icontext.js";
import * as WebdaError from "../errors/errors.js";
import { copyClientInput, DomainService, sanitizeModelInput, sanitizeModelText } from "./domainservice.service.js";
import { parse, postprocess, preprocess } from "micromark";

/**
 * The texts of the table of #1068: plain user text that the HTML sanitization corrupts
 */
const PLAIN_TEXTS = ["R&D", "a && b", "Tom <3 Jerry", "A-->B"];

/**
 * A display name refuses control and format characters, and surrounding spaces
 */
const DISPLAY_NAME_PATTERN = "^(?!\\s)[^\\p{Cc}\\p{Cf}]*(?<!\\s)$";

/**
 * Model whose `displayName` (and other texts) opt out of the HTML sanitization
 */
class Team extends UuidModel {
  displayName?: string;
  description?: string;
  labels?: string[];
  aliases?: Record<string, string>;
  profile?: { bio?: string; motto?: string };
  members?: { name: string; role?: string }[];
  meta?: any;
  owner?: string;
  /**
   * Record every input the DomainService handed to the model
   */
  static canAct(): boolean {
    return true;
  }

  static getProtectedAttributes(): string[] {
    return ["owner"];
  }
}

/**
 * Child of Team, created through the nested route: the transport injects the parent in the body
 */
class TeamNote extends UuidModel {
  team: string;
  title?: string;
  body?: string;

  static canAct(_context: IOperationContext): boolean {
    return true;
  }
}

Team.registerSerializer();
TeamNote.registerSerializer();

const NONE = { [SANITIZE_KEYWORD]: "none" };

const TEAM_SCHEMA: any = {
  type: "object",
  properties: {
    uuid: { type: "string" },
    displayName: { type: "string", pattern: DISPLAY_NAME_PATTERN, ...NONE },
    description: { type: "string" },
    // `text` names the default, an unknown mode is sanitized like it
    summary: { type: "string", [SANITIZE_KEYWORD]: "text" },
    legacy: { type: "string", [SANITIZE_KEYWORD]: "wiki" },
    notes: { type: "string", [SANITIZE_KEYWORD]: "markdown" },
    content: { type: "string", [SANITIZE_KEYWORD]: "html" },
    // The mode of an array applies to its items, unless an item names its own
    pages: { type: "array", items: { type: "string" }, [SANITIZE_KEYWORD]: "markdown" },
    plain: { type: "array", items: { type: "string", [SANITIZE_KEYWORD]: "text" }, ...NONE },
    labels: { type: "array", items: { type: "string" }, ...NONE },
    aliases: { type: "object", additionalProperties: { type: "string" }, ...NONE },
    nickname: { anyOf: [{ type: "string" }, { type: "null" }], ...NONE },
    profile: { $ref: "#/definitions/Profile" },
    members: { type: "array", items: { $ref: "#/definitions/Member" } },
    // A free-form value: the keyword covers it whole; it is ignored on a number
    meta: { type: "object", ...NONE },
    count: { type: "number", ...NONE },
    owner: { type: "string", ...NONE }
  },
  definitions: {
    Profile: {
      type: "object",
      properties: { bio: { type: "string", ...NONE }, motto: { type: "string" } }
    },
    Member: {
      type: "object",
      properties: { name: { type: "string", ...NONE }, role: { type: "string" } },
      required: ["name"]
    }
  }
};

const TEAM_NOTE_SCHEMA: any = {
  type: "object",
  properties: {
    uuid: { type: "string" },
    team: { type: "string" },
    title: { type: "string", ...NONE },
    body: { type: "string" }
  }
};

/**
 * Keeps attributes for the server, at several depths
 */
class Vault extends UuidModel {
  box?: any;
  code?: string;
  rack?: any;
  slots?: any[];
  kept?: any;
  static canAct(): boolean {
    return true;
  }
}

/**
 * Declares them again without the tag: neither its input schema nor its `ServerOnly` says it
 */
class OpenVault extends Vault {}

/**
 * Two classes below
 */
class OpenVaultBelow extends OpenVault {}

const SERVER = { serverOnly: true };
const VAULT_SERVER_ONLY: any = {
  properties: {
    code: SERVER,
    box: { properties: { pin: SERVER } },
    rack: { properties: { inner: { properties: { key: SERVER } } } },
    slots: { items: { properties: { pin: SERVER } } },
    kept: { properties: { hash: SERVER } }
  }
};
const VAULT_SCHEMA: any = {
  type: "object",
  properties: { uuid: { type: "string" }, code: { type: "string" }, box: {}, rack: {}, slots: {}, kept: {} }
};

const ECHO_SCHEMA: any = {
  type: "object",
  properties: {
    payload: {
      type: "object",
      properties: { title: { type: "string", ...NONE }, body: { type: "string" } }
    }
  },
  required: ["payload"]
};

/**
 * Minimal metadata for a model registered at runtime
 * @param id - the model identifier
 * @param schema - its input schema
 * @param relations - its relations
 * @returns the metadata
 */
function metadata(id: string, schema: any, relations: any = {}): any {
  return {
    Identifier: id,
    Ancestors: [],
    Subclasses: [],
    Relations: relations,
    PrimaryKey: ["uuid"],
    Events: [],
    // `__hash` is `@serverOnly`: stored, and not part of the input schema
    Schemas: {
      Input: schema,
      Output: schema,
      ServerOnly: { properties: { __hash: { serverOnly: true } } }
    },
    Actions: {},
    Import: "",
    Plural: id.split("/").pop() + "s",
    Reflection: {}
  };
}

/**
 * Per-attribute opt-out of the input HTML sanitization (#1068), through the real REST path
 * (Router -> RESTOperationsTransport -> callOperation -> DomainService) and the other entry points
 */
@suite
class DomainServiceSanitizeTest extends WebdaApplicationTest {
  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  protected async buildWebda() {
    const core = await super.buildWebda();
    core.getBeans = () => {};
    core.registerBeans = () => {};
    const app = useApplication<Application>();
    for (const [id, schema] of Object.entries({
      "WebdaDemo/Team": TEAM_SCHEMA,
      "WebdaDemo/TeamNote": TEAM_NOTE_SCHEMA,
      "WebdaDemo/Echo.input": ECHO_SCHEMA
    })) {
      // Validated lazily from the application registry
      app.getSchemas()[id] = schema;
    }
    app.addModel("WebdaDemo/Team", Team, metadata("WebdaDemo/Team", TEAM_SCHEMA));
    app.addModel(
      "WebdaDemo/TeamNote",
      TeamNote,
      metadata("WebdaDemo/TeamNote", TEAM_NOTE_SCHEMA, { parent: { attribute: "team", model: "WebdaDemo/Team" } })
    );
    for (const [clazz, serverOnly] of [
      [Vault, { ServerOnly: VAULT_SERVER_ONLY }],
      // Not declared again: its own schema has it, as the compiler writes it
      [OpenVault, { ServerOnly: { properties: { kept: VAULT_SERVER_ONLY.properties.kept } } }],
      [OpenVaultBelow, {}]
    ] as [any, any][]) {
      const id = `WebdaDemo/${clazz.name}`;
      const meta = metadata(id, VAULT_SCHEMA);
      delete meta.Schemas.ServerOnly;
      Object.assign(meta.Schemas, serverOnly);
      app.getSchemas()[id] = VAULT_SCHEMA;
      app.addModel(id, clazz, meta);
      clazz.registerSerializer(true, id);
    }
    const router = new Router("Router", new RouterParameters().load({}));
    this.registerService(router);
    router.resolve();
    await router.init();
    return core;
  }

  async beforeAll(init: boolean = true) {
    await super.beforeAll(init);
    // A service operation whose whole body is one argument (`rest.body`)
    const domain: any = useDynamicService<DomainService>("DomainService");
    domain.echoPayload = async function echoPayload(payload: any) {
      return payload;
    };
    registerOperation("Sanitize.Echo", {
      service: "DomainService",
      method: "echoPayload",
      input: "WebdaDemo/Echo.input",
      rest: { method: "post", path: "sanitize/echo", body: "payload" }
    } as any);
    const transport = new RESTOperationsTransport(
      "SanitizeTransport",
      new RESTOperationsTransportParameters().load({ url: "/s/", exposeOpenAPI: false })
    );
    this.registerService(transport);
    transport.resolve();
    await transport.init();
    // The same operations with the query in the URL
    const viaGet = new RESTOperationsTransport(
      "SanitizeTransportGet",
      new RESTOperationsTransportParameters().load({ url: "/g/", exposeOpenAPI: false, queryMethod: "GET" })
    );
    this.registerService(viaGet);
    viaGet.resolve();
    await viaGet.init();
  }

  async beforeEach() {
    await super.beforeEach();
    registerRepository(Team, new MemoryRepository(Team, ["uuid"]));
    registerRepository(TeamNote, new MemoryRepository(TeamNote, ["uuid"]));
    for (const clazz of [Vault, OpenVault, OpenVaultBelow]) {
      registerRepository(clazz, new MemoryRepository(clazz, ["uuid"]) as any);
    }
    await Team.create({ uuid: "team-a", displayName: "Initial", description: "Initial" } as any);
  }

  /**
   * Run a request through the Router
   * @param method - HTTP method
   * @param url - URL
   * @param body - request body
   * @returns the status code and the parsed body (the error message when refused)
   */
  async request(method: HttpMethodType, url: string, body?: any): Promise<{ status: number; body: any }> {
    const httpContext = new HttpContext("test.webda.io", method, url, "http", 80, {});
    if (body !== undefined) {
      httpContext.setBody(body);
    }
    httpContext.setClientIp("127.0.0.1");
    const ctx = new WebContext(httpContext);
    ctx.newSession();
    ctx.getSession().login("user", "user");
    let status = 0;
    let error: string | undefined;
    await runWithContext(ctx, async () => {
      try {
        await useRouter().execute(ctx);
        status = ctx.statusCode;
      } catch (err) {
        if (err instanceof WebdaError.HttpError) {
          status = err.getResponseCode();
          error = err.message;
        } else {
          throw err;
        }
      }
    });
    const raw = <string>ctx.getResponseBody() || error;
    let parsed: any = raw;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      // keep raw
    }
    return { status, body: parsed };
  }

  /**
   * An operation context carrying a JSON body
   * @param body - the body
   * @returns the context
   */
  async context(body: any): Promise<SimpleOperationContext> {
    const ctx = new SimpleOperationContext();
    await ctx.init();
    ctx.setInput(Buffer.from(JSON.stringify(body)));
    return ctx;
  }

  @test
  async whatAParentKeepsForTheServerIsNotStored() {
    const sent = (label: string) => ({
      code: label,
      box: { pin: label, label },
      rack: { inner: { key: label, label } },
      slots: [{ pin: label, label }, null, label]
    });
    const stored = (label: string) => ({
      box: { label },
      rack: { inner: { label } },
      slots: [{ label }, null, label]
    });
    for (const [clazz, url] of [
      [OpenVault, "/s/openVaults"],
      [OpenVaultBelow, "/s/openVaultBelows"]
    ] as [any, string][]) {
      const created = await this.request("POST", url, sent("created"));
      assert.strictEqual(created.status, 200, JSON.stringify(created.body));
      const read = async () => {
        const { code, box, rack, slots }: any = await clazz.ref(created.body.uuid).get();
        return JSON.parse(JSON.stringify({ code, box, rack, slots }));
      };
      assert.deepStrictEqual(await read(), stored("created"));
      for (const method of ["PATCH", "PUT"] as const) {
        const updated = await this.request(method, `${url}/${created.body.uuid}`, sent(method));
        assert.strictEqual(updated.status < 300, true, JSON.stringify(updated.body));
        assert.deepStrictEqual(await read(), stored(method));
      }
    }
  }

  @test
  async anUpdateKeepsWhatAClientCannotWriteBelowAnAttribute() {
    const stored = () => ({
      code: "c0de",
      box: { pin: "1234", label: "stored" },
      rack: { inner: { key: "k3y", label: "stored" } },
      slots: [{ pin: "s1", label: "stored" }]
    });
    for (const [clazz, url] of [
      [Vault, "/s/vaults"],
      [OpenVault, "/s/openVaults"]
    ] as [any, string][]) {
      for (const method of ["PATCH", "PUT"] as const) {
        const uuid = `${clazz.name}-${method}`;
        await clazz.create({ uuid, ...stored() });
        // What a client sends never has them, and what it sends for them is not written
        const updated = await this.request(method, `${url}/${uuid}`, {
          box: { label: method, pin: "client" },
          rack: { inner: { label: method } }
        });
        assert.strictEqual(updated.status < 300, true, JSON.stringify(updated.body));
        const { code, box, rack, slots }: any = await clazz.ref(uuid).get();
        assert.deepStrictEqual(JSON.parse(JSON.stringify({ code, box, rack, slots })), {
          code: "c0de",
          box: { pin: "1234", label: method },
          rack: { inner: { key: "k3y", label: method } },
          slots: [{ pin: "s1", label: "stored" }]
        });
      }
    }
  }

  @test
  nestedProtectedValuesAreGivenBack() {
    const schemas = {
      Stored: {
        properties: {
          // An attribute of the model itself is left out by the update, not given back
          owner: { readOnly: true },
          profile: { $ref: "#/definitions/Profile" },
          quotas: { type: "object", additionalProperties: { $ref: "#/definitions/Quota" } },
          either: { anyOf: [{ type: "string" }, { $ref: "#/definitions/Quota" }] },
          tags: { type: "array", items: { $ref: "#/definitions/Quota" } },
          loop: { $ref: "#/definitions/Loop" },
          gone: { $ref: "#/definitions/Gone" }
        },
        definitions: {
          Profile: {
            properties: {
              name: { type: "string" },
              verifiedAt: { type: "string", readOnly: true },
              flags: { $ref: "#/definitions/Flags", serverOnly: true },
              address: { $ref: "#/definitions/Address" }
            }
          },
          Flags: { properties: { admin: { type: "boolean" } } },
          Address: { properties: { city: { type: "string" }, geocode: { readonly: true } } },
          Quota: { properties: { limit: { type: "number" }, used: { type: "number", readOnly: true } } },
          Loop: { $ref: "#/definitions/Loop" }
        }
      }
    };
    class Account extends UuidModel {}
    (Account as any).Metadata = { Schemas: schemas };
    // A model without schemas protects nothing below its attributes
    class Bare extends UuidModel {}
    (Bare as any).Metadata = {};
    assert.deepStrictEqual(keepNestedProtected(Bare, { a: { b: 1 } }, { a: { b: 2, c: 3 } }), { a: { b: 1 } });
    const kept = {
      owner: "me",
      profile: {
        name: "stored",
        verifiedAt: "2024-01-01",
        flags: { admin: true },
        address: { city: "stored", geocode: [1, 2] }
      },
      quotas: { disk: { limit: 1, used: 7 }, cpu: { limit: 1, used: 3 } },
      either: { limit: 1, used: 9 },
      tags: [{ limit: 1, used: 5 }],
      loop: { a: 1 },
      gone: { a: 1 }
    };
    const input = {
      owner: "client",
      profile: { name: "client", flags: { admin: false }, address: { city: "client" } },
      quotas: { disk: { limit: 100, used: 0 }, net: { limit: 5, used: 0 }, cpu: "all" },
      either: { limit: 2 },
      tags: [{ limit: 2 }],
      loop: { b: 2 },
      gone: { b: 2 }
    };
    assert.strictEqual(keepNestedProtected(Account, input, kept), input);
    assert.deepStrictEqual(input, {
      owner: "client",
      profile: {
        name: "client",
        verifiedAt: "2024-01-01",
        flags: { admin: true },
        address: { city: "client", geocode: [1, 2] }
      },
      // The entry of a record is followed by its key, a new one has nothing to keep
      quotas: { disk: { limit: 100, used: 7 }, net: { limit: 5, used: 0 }, cpu: "all" },
      either: { limit: 2, used: 9 },
      // An item of a list is the stored one at the same place
      tags: [{ limit: 2, used: 5 }],
      loop: { b: 2 },
      gone: { b: 2 }
    });
    // What the stored object does not hold cannot be set through the value of an attribute
    const fresh = { profile: { name: "client", verifiedAt: "now", flags: { admin: true } } };
    assert.deepStrictEqual(keepNestedProtected(Account, fresh, { profile: { name: "stored" } }), {
      profile: { name: "client" }
    });
    // A computed attribute of the stored object that cannot be read holds nothing to keep
    const unreadable = (name: string) =>
      Object.defineProperty({}, name, {
        enumerable: true,
        get() {
          throw new Error("unreadable");
        }
      });
    assert.deepStrictEqual(
      keepNestedProtected(
        Account,
        { profile: { name: "client" }, quotas: { disk: { limit: 1 } } },
        Object.assign(unreadable("profile"), { quotas: unreadable("disk") })
      ),
      { profile: { name: "client" }, quotas: { disk: { limit: 1 } } }
    );
    assert.deepStrictEqual(
      keepNestedProtected(
        Account,
        { profile: { name: "client", verifiedAt: "now" } },
        { profile: unreadable("verifiedAt") }
      ),
      { profile: { name: "client" } }
    );
    // Nothing to follow
    assert.strictEqual(keepNestedProtected(Account, "text", kept), "text");
    assert.deepStrictEqual(keepNestedProtected(Account, { profile: {} }, undefined), { profile: {} });
    assert.deepStrictEqual(keepNestedProtected(class {}, { profile: {} }, kept), { profile: {} });
    assert.deepStrictEqual(keepNestedProtected(undefined, { profile: {} }, kept), { profile: {} });
  }

  @test
  itemsOfAListKeepWhatTheServerWrote() {
    const schemas = {
      Stored: {
        properties: {
          steps: { type: "array", items: { $ref: "#/definitions/Quota" } },
          members: { type: "array", items: { $ref: "#/definitions/Member" } },
          groups: { type: "object", additionalProperties: { type: "array", items: { $ref: "#/definitions/Quota" } } },
          grid: { type: "array", items: { type: "array", items: { $ref: "#/definitions/Quota" } } },
          boxes: { type: "array", items: { $ref: "#/definitions/Box" } },
          bags: { type: "array", items: { type: "object", additionalProperties: { $ref: "#/definitions/Quota" } } },
          either: { anyOf: [{ type: "string" }, { type: "array", items: { $ref: "#/definitions/Quota" } }] },
          names: { type: "array", items: { type: "string" } },
          pair: { type: "array", items: [{ type: "string" }, { type: "number" }] },
          plain: { type: "array", items: { properties: { label: { type: "string" } } } }
        },
        definitions: {
          Quota: { properties: { limit: { type: "number" }, used: { type: "number", readOnly: true } } },
          Member: {
            properties: { uuid: { type: "string" }, role: { type: "string" }, verified: { serverOnly: true } }
          },
          Box: {
            properties: { inner: { $ref: "#/definitions/Quota" }, list: { $ref: "#/definitions/Quota" } },
            additionalProperties: { $ref: "#/definitions/Quota" }
          }
        }
      }
    };
    class Board extends UuidModel {}
    (Board as any).Metadata = { Schemas: schemas };
    const refused = (item: number, attribute: string) => (err: Error) =>
      err instanceof WebdaError.BadRequest &&
      err.message.startsWith(`'${attribute}': the item ${item} holds values only the server writes`);

    // An item is the stored one at the same place: it keeps what a client cannot write, a new item has nothing to keep
    const steps = [{ limit: 1, used: 5 }, { limit: 2, used: 6 }, { limit: 3 }];
    assert.deepStrictEqual(
      keepNestedProtected(
        Board,
        { steps: [{ limit: 9 }, { limit: 8, used: 0 }, { limit: 7 }, { limit: 6 }] },
        { steps }
      ),
      { steps: [{ limit: 9, used: 5 }, { limit: 8, used: 6 }, { limit: 7 }, { limit: 6 }] }
    );
    // An item that holds nothing of the server is removed or replaced like before
    assert.deepStrictEqual(keepNestedProtected(Board, { steps: [{ limit: 9 }, { limit: 8 }] }, { steps }), {
      steps: [
        { limit: 9, used: 5 },
        { limit: 8, used: 6 }
      ]
    });
    assert.deepStrictEqual(keepNestedProtected(Board, { steps: [{ limit: 9 }, { limit: 8 }, "text"] }, { steps }), {
      steps: [{ limit: 9, used: 5 }, { limit: 8, used: 6 }, "text"]
    });
    // One that does would lose it: the write is refused
    assert.throws(() => keepNestedProtected(Board, { steps: [{ limit: 9 }] }, { steps }), refused(1, "steps"));
    assert.throws(() => keepNestedProtected(Board, { steps: [] }, { steps }), refused(0, "steps"));
    assert.throws(() => keepNestedProtected(Board, { steps: ["text", { limit: 8 }] }, { steps }), refused(0, "steps"));
    assert.throws(
      () => keepNestedProtected(Board, { steps: [] }, { steps }),
      (err: Error) => !err.message.includes("with the same")
    );
    // Nothing stored, or not a list: nothing to keep
    assert.deepStrictEqual(keepNestedProtected(Board, { steps: [{ limit: 1, used: 2 }] }, {}), {
      steps: [{ limit: 1, used: 2 }]
    });
    assert.deepStrictEqual(keepNestedProtected(Board, { steps: [{ limit: 1 }] }, { steps: "none" }), {
      steps: [{ limit: 1 }]
    });

    // With a key, an item is the stored one at the same place with the same key
    const members = [
      { uuid: "a", role: "owner", verified: true },
      { uuid: "b", role: "guest" }
    ];
    assert.deepStrictEqual(
      keepNestedProtected(
        Board,
        { members: [{ uuid: "a", role: "admin", verified: false }, { uuid: "c" }] },
        { members }
      ),
      { members: [{ uuid: "a", role: "admin", verified: true }, { uuid: "c" }] }
    );
    for (const written of [[{ uuid: "b", role: "guest" }], [{ uuid: "z", role: "owner" }], [{ role: "owner" }]]) {
      assert.throws(
        () => keepNestedProtected(Board, { members: written }, { members }),
        (err: Error) => refused(0, "members")(err) && err.message.includes("with the same 'uuid'")
      );
    }

    // In the lists of a record, below the items, and in one of the forms of an attribute
    assert.deepStrictEqual(
      keepNestedProtected(
        Board,
        { groups: { g1: [{ limit: 5 }], g2: [{ limit: 6 }] }, either: [{ limit: 7 }] },
        { groups: { g1: [{ limit: 1, used: 2 }] }, either: [{ limit: 1, used: 3 }] }
      ),
      { groups: { g1: [{ limit: 5, used: 2 }], g2: [{ limit: 6 }] }, either: [{ limit: 7, used: 3 }] }
    );
    assert.throws(
      () => keepNestedProtected(Board, { groups: { g1: [] } }, { groups: { g1: [{ limit: 1, used: 2 }] } }),
      refused(0, "g1")
    );
    assert.throws(
      () => keepNestedProtected(Board, { either: [] }, { either: [{ limit: 1, used: 3 }] }),
      refused(0, "either")
    );
    const boxes = [{ inner: { limit: 1, used: 4 }, list: "text", other: { limit: 1 } }];
    assert.deepStrictEqual(keepNestedProtected(Board, { boxes: [{ inner: { limit: 2 } }] }, { boxes }), {
      boxes: [{ inner: { limit: 2, used: 4 } }]
    });
    assert.throws(() => keepNestedProtected(Board, { boxes: [] }, { boxes }), refused(0, "boxes"));
    assert.throws(
      () => keepNestedProtected(Board, { boxes: [] }, { boxes: [{ extra: { limit: 1, used: 4 } }] }),
      refused(0, "boxes")
    );
    assert.deepStrictEqual(
      keepNestedProtected(Board, { boxes: [] }, { boxes: [{ inner: { limit: 1 }, extra: { limit: 1 }, list: [1] }] }),
      { boxes: [] }
    );
    assert.throws(
      () => keepNestedProtected(Board, { bags: [] }, { bags: [{ disk: { limit: 1, used: 4 } }] }),
      refused(0, "bags")
    );
    assert.deepStrictEqual(
      keepNestedProtected(Board, { bags: [{ disk: { limit: 2 } }] }, { bags: [{ disk: { limit: 1, used: 4 } }] }),
      { bags: [{ disk: { limit: 2, used: 4 } }] }
    );
    // The items of a list of lists are not matched: a list that holds something of the server is not replaced
    assert.deepStrictEqual(keepNestedProtected(Board, { grid: [[{ limit: 2 }]] }, { grid: [[{ limit: 1 }], "text"] }), {
      grid: [[{ limit: 2 }]]
    });
    assert.throws(
      () => keepNestedProtected(Board, { grid: [[{ limit: 2 }]] }, { grid: [[{ limit: 1, used: 1 }]] }),
      refused(0, "grid")
    );
    // Lists that hold nothing of the server are replaced
    assert.deepStrictEqual(
      keepNestedProtected(
        Board,
        { names: ["c"], pair: ["d", 2], plain: [{ label: "new" }], unknown: [{ a: 1 }] },
        { names: ["a", "b"], pair: ["a", 1], plain: [{ label: "old" }, { label: "gone" }], unknown: [{ b: 2 }, 3] }
      ),
      { names: ["c"], pair: ["d", 2], plain: [{ label: "new" }], unknown: [{ a: 1 }] }
    );

    // Split Input / ServerOnly schemas (as the compiler generates them): the key lives in Input while @serverOnly
    // lives in ServerOnly, and a refused reorder must neither succeed nor mutate the input in place
    class SplitBoard extends UuidModel {}
    (SplitBoard as any).Metadata = {
      Schemas: {
        Input: {
          properties: {
            entries: {
              type: "array",
              items: { properties: { id: { type: "string" }, label: { type: "string" } } }
            }
          }
        },
        ServerOnly: {
          properties: {
            entries: {
              type: "array",
              items: { properties: { secret: { serverOnly: true } } }
            }
          }
        }
      }
    };
    const storedEntries = [
      { id: "a", label: "A", secret: "s-a" },
      { id: "b", label: "B", secret: "s-b" }
    ];
    assert.deepStrictEqual(
      keepNestedProtected(
        SplitBoard,
        {
          entries: [
            { id: "a", label: "A2" },
            { id: "b", label: "B2" }
          ]
        },
        { entries: storedEntries }
      ),
      {
        entries: [
          { id: "a", label: "A2", secret: "s-a" },
          { id: "b", label: "B2", secret: "s-b" }
        ]
      }
    );
    const reordered = {
      entries: [
        { id: "b", label: "B" },
        { id: "a", label: "A" }
      ]
    };
    assert.throws(
      () => keepNestedProtected(SplitBoard, reordered, { entries: storedEntries }),
      (err: Error) => refused(0, "entries")(err) && err.message.includes("with the same 'id'")
    );
    assert.deepStrictEqual(reordered, {
      entries: [
        { id: "b", label: "B" },
        { id: "a", label: "A" }
      ]
    });
  }

  @test
  mappedAttributesAreNotTakenFromAClient() {
    class Album extends UuidModel {}
    (Album as any).Metadata = metadata("WebdaDemo/Album", VAULT_SCHEMA, {
      maps: [{ attribute: "tracks", model: "WebdaDemo/Track", targetLink: "album", targetAttributes: ["title"] }]
    });
    assert.deepStrictEqual(
      sanitizeModelInput(Album as any, { title: "kept", tracks: [{ uuid: "forged", title: "forged" }] }),
      { title: "kept" }
    );
  }

  @test
  redeclaredServerOnlyInputs() {
    const bytes = Buffer.from("pin");
    const input = { "box.pin": "x", box: Object.assign(Object.create(null), { pin: "x", bytes }), kept: { hash: "x" } };
    // An attribute that is not declared again is left to the input schema of the model
    const output: any = sanitizeModelInput(OpenVault, input);
    assert.deepStrictEqual(Object.keys(output), ["box", "kept"]);
    assert.deepStrictEqual(Object.keys(output.box), ["bytes"]);
    assert.strictEqual(output.box.bytes, bytes);
    assert.deepStrictEqual(output.kept, { hash: "x" });
    // Nothing is declared again in the class marking them
    assert.deepStrictEqual(sanitizeModelInput(Vault, { box: { pin: "x" } }), { box: { pin: "x" } });
  }

  /**
   * A model declaring again what its parent marks, counting the readings of the parent schema
   * @param serverOnly - the schema of the parent class
   * @returns the removal, giving the number of schema nodes read for an input
   */
  private counted(serverOnly: any) {
    let reads = 0;
    // The definitions are looked up, not read
    const count = (schema: any): any =>
      new Proxy(schema, {
        get: (target, name) => {
          if (name === "properties") reads++;
          const value = target[name];
          return value && typeof value === "object" && name !== "serverOnly" ? count(value) : value;
        }
      });
    class Marking {
      static Metadata: any = { Schemas: { ServerOnly: count(serverOnly) } };
    }
    class Redeclaring extends Marking {
      static Metadata: any = { Schemas: {} };
    }
    return (input: any) => {
      reads = 0;
      removeRedeclaredServerOnly(Redeclaring, input);
      return reads;
    };
  }

  @test
  redeclaredServerOnlyCostIsLinear() {
    /**
     * @param depth - the number of objects
     * @returns nested objects
     */
    const chain = (depth: number, leaf: any = {}): any => {
      let value = leaf;
      for (let i = 0; i < depth; i++) value = { a: value };
      return value;
    };
    // Nothing is marked below `list`: it is not read, whatever its size
    const marked = this.counted(VAULT_SERVER_ONLY);
    const body = (count: number, depth: number) => ({
      rack: { list: Array.from({ length: count }, () => chain(depth)), inner: { key: "x" } }
    });
    const small = marked(body(1, 1));
    const input = body(40, 1000);
    assert.strictEqual(marked(input), small);
    assert.deepStrictEqual(input.rack.inner, {});
    assert.strictEqual(marked({ meta: chain(50000) }), marked({ meta: 1 }));
    // Marked at every depth: each object is read once more, however deep it is
    const Tree = { properties: { pin: SERVER, a: { $ref: "#/definitions/Tree" } } };
    const deep = this.counted({ ...Tree, definitions: { Tree } });
    const [one, two, four] = [1000, 2000, 4000].map(depth => deep(chain(depth)));
    assert.strictEqual(two - one, 1000);
    assert.strictEqual(four - two, 2000);
    // Deeper than the stack
    const leaf = { pin: "x", kept: 1 };
    deep(chain(100000, leaf));
    assert.deepStrictEqual(leaf, { kept: 1 });
    // A class whose parents mark nothing reads nothing
    const vault = { box: { pin: "x" } };
    removeRedeclaredServerOnly(Vault, new Proxy(vault, { ownKeys: () => assert.fail("read") }));
  }

  @test
  async taggedTextIsStoredAsSent() {
    for (const text of PLAIN_TEXTS) {
      const created = await this.request("POST", "/s/teams", { displayName: text, description: text });
      assert.strictEqual(created.status, 200, JSON.stringify(created.body));
      const stored: any = await Team.ref(created.body.uuid).get();
      assert.strictEqual(stored.displayName, text, "the tagged attribute is kept verbatim");
      assert.strictEqual(created.body.displayName, text);
      assert.notStrictEqual(stored.description, text, "the untagged attribute is still sanitized");
      // The same on update and patch
      const patched = await this.request("PATCH", `/s/teams/${created.body.uuid}`, {
        displayName: `${text} 2`,
        description: `${text} 2`
      });
      assert.strictEqual(patched.status, 200, JSON.stringify(patched.body));
      const updated = await this.request("PUT", `/s/teams/${created.body.uuid}`, { displayName: `${text} 3` });
      assert.strictEqual(updated.status, 200, JSON.stringify(updated.body));
      assert.strictEqual((await Team.ref(created.body.uuid).get()).displayName, `${text} 3`);
    }
    // What the default sanitization stores, as listed in the issue
    const untagged = await this.request("POST", "/s/teams", { description: "R&D" });
    assert.strictEqual(untagged.status, 200);
    assert.strictEqual((await Team.ref(untagged.body.uuid).get()).description, "R&amp;D");
    const cut = await this.request("PATCH", `/s/teams/${untagged.body.uuid}`, { description: "Tom <3 Jerry" });
    assert.strictEqual(cut.status, 200);
    assert.ok(!(await Team.ref(untagged.body.uuid).get()).description.includes("<"));
  }

  @test
  async storedTextIsTheValidatedOne() {
    // #1068, reproduction 1: the sanitized form ("Ax") is valid, the text itself holds BEL and RIGHT-TO-LEFT OVERRIDE
    const res = await this.request("PATCH", "/s/teams/team-a", {
      displayName: 'A<i title="\u0007‮">x</i>'
    });
    assert.strictEqual(res.status, 400, "the text that would be stored is the one validated");
    assert.match(JSON.stringify(res.body), /displayName/);
    assert.strictEqual((await Team.ref("team-a").get()).displayName, "Initial", "nothing stored");
    // Control characters alone are refused the same way
    assert.strictEqual((await this.request("PATCH", "/s/teams/team-a", { displayName: "A\u0007" })).status, 400);
  }

  @test
  async validTextAsSentIsAccepted() {
    // #1068, reproduction 2: sanitized to "R&amp;D " (trailing space), this failed a "no surrounding space" pattern
    const res = await this.request("PATCH", "/s/teams/team-a", { displayName: "R&D <team>" });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.displayName, "R&D <team>");
    assert.strictEqual((await Team.ref("team-a").get()).displayName, "R&D <team>");
    // The pattern still applies, to the text as sent
    assert.strictEqual((await this.request("PATCH", "/s/teams/team-a", { displayName: "R&D " })).status, 400);
  }

  @test
  async unavailableSanitizerFailsTheOperation() {
    // micromark is an optional peer dependency: without it a Markdown text is refused, never stored as received
    const ctx = await this.context({ notes: "<script>alert(1)</script>" });
    ctx.getInput = async () => {
      throw new SanitizerUnavailable();
    };
    await assert.rejects(
      () => callOperation(ctx, "Team.Create"),
      (err: any) => err instanceof SanitizerUnavailable && err.getResponseCode() === 501
    );
    assert.strictEqual((await Team.query("")).results.length, 1, "nothing created");
    // Neither is any other failure to read the body taken for an absent one
    const unreadable = await this.context({});
    unreadable.setParameters({ uuid: "team-a" });
    unreadable.getInput = async () => {
      throw new Error("unreadable");
    };
    await assert.rejects(() => callOperation(unreadable, "Team.Get"), /unreadable/);
  }

  @test
  async oneObjectIsValidatedAuthorizedAndUsed() {
    const ctx = await this.context({ uuid: "one", displayName: "R&D <team>", profile: { bio: "a && b" } });
    let seen: any;
    const domain: any = useDynamicService<DomainService>("DomainService");
    const getModelInput = domain.getModelInput;
    domain.getModelInput = async function spy(context: any) {
      seen = await getModelInput.call(this, context);
      return seen;
    };
    try {
      await callOperation(ctx, "Team.Create");
    } finally {
      domain.getModelInput = getModelInput;
    }
    const resolved = ctx.getExtension<any>("operationResolvedInput");
    assert.strictEqual(resolved.displayName, "R&D <team>", "validated and authorized on the text as sent");
    assert.strictEqual(seen.displayName, "R&D <team>");
    // The model input is the body the operation validated, not a second read of it
    assert.strictEqual(seen, await ctx.getInput());
    assert.strictEqual(seen.profile, resolved.profile);
    assert.strictEqual(await readOperationBody(ctx, "Team.Create"), seen);
  }

  @test
  async nestedTextsArraysAndRecords() {
    const res = await this.request("POST", "/s/teams", {
      labels: ["R&D", "<b>bold</b>"],
      aliases: { short: "a && b" },
      nickname: "Tom <3 Jerry",
      profile: { bio: "A-->B", motto: "R&D" },
      members: [
        { name: "R&D", role: "R&D" },
        { name: "Tom <3 Jerry", role: "<b>lead</b>" }
      ],
      summary: "R&D",
      legacy: "R&D"
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const stored: any = await Team.ref(res.body.uuid).get();
    assert.deepStrictEqual(stored.labels, ["R&D", "<b>bold</b>"]);
    assert.deepStrictEqual(stored.aliases, { short: "a && b" });
    assert.strictEqual(stored.nickname, "Tom <3 Jerry");
    assert.deepStrictEqual(stored.profile, { bio: "A-->B", motto: "R&amp;D" });
    assert.deepStrictEqual(stored.members, [
      { name: "R&D", role: "R&amp;D" },
      { name: "Tom <3 Jerry", role: "lead" }
    ]);
    // `text` is the default by name, an unknown mode falls back to it
    assert.strictEqual(stored.summary, "R&amp;D");
    assert.strictEqual(stored.legacy, "R&amp;D");
  }

  @test
  async safetyRails() {
    // The keyword does nothing on a number; on a free-form object it covers the whole value (`meta.**`)
    assert.deepStrictEqual(getModelSanitizeModes(Team), {
      displayName: "none",
      notes: "markdown",
      content: "html",
      "pages.*": "markdown",
      "labels.*": "none",
      "aliases.*": "none",
      nickname: "none",
      "profile.bio": "none",
      "members.*.name": "none",
      owner: "none",
      "meta.**": "none"
    });
    const res = await this.request("POST", "/s/teams", {
      displayName: "R&D",
      meta: { html: "<script>alert(1)</script>R&D", deep: { text: "<b>x</b>" } },
      owner: "<b>me</b>",
      __hash: "R&D"
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const stored: any = await Team.ref(res.body.uuid).get();
    // A free-form attribute tagged `none` is stored as sent, at any depth: an explicit opt-in, its reader must never
    // render it as HTML
    assert.deepStrictEqual(stored.meta, { html: "<script>alert(1)</script>R&D", deep: { text: "<b>x</b>" } });
    // Protected and server-only attributes are stripped
    assert.strictEqual(stored.owner, undefined);
    assert.strictEqual(stored.__hash, undefined);
    // A value that is not a text is never kept as sent: here the schema refuses it
    const object = await this.request("POST", "/s/teams", { displayName: { html: "<b>x</b>" } });
    assert.strictEqual(object.status, 400);
    const items = await this.request("POST", "/s/teams", { labels: [["<b>x</b>"]] });
    assert.strictEqual(items.status, 400);
    // ... and without a schema to refuse it, it is sanitized like any other value
    assert.deepStrictEqual(
      await sanitizeModelText(Team as any, { displayName: { html: "<b>x</b>" }, labels: [["<i>y</i>"], "R&D"] }),
      { displayName: { html: "x" }, labels: [["y"], "R&D"] }
    );
  }

  @test
  async nestedCreateKeepsTheInjectedParent() {
    // The transport writes the parent in the body it reads before calling the operation
    const res = await this.request("POST", "/s/teams/team-a/teamNotes", { title: "R&D <draft>", body: "R&D" });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const stored: any = await TeamNote.ref(res.body.uuid).get();
    assert.strictEqual(stored.team, "team-a");
    assert.strictEqual(stored.title, "R&D <draft>");
    assert.strictEqual(stored.body, "R&amp;D");
  }

  @test
  async serviceOperationInputSchema() {
    // The opt-out comes from the operation input schema: a service operation gets it like a model one
    const ctx = await this.context({ payload: { title: "R&D <x>", body: "R&D" } });
    await callOperation(ctx, "Sanitize.Echo");
    assert.deepStrictEqual(JSON.parse(ctx.getOutput()), { title: "R&D <x>", body: "R&amp;D" });
    // Over REST the whole body is the `payload` argument: the paths are relative to it
    const res = await this.request("POST", "/s/sanitize/echo", { title: "a && b", body: "a && b" });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(res.body, { title: "a && b", body: "a &amp;&amp; b" });
  }

  @test
  async otherEntryPoints() {
    // What a caller outside the operations (an offline push, an import) applies to model data
    const input = {
      displayName: "R&D <team>",
      description: "R&D <team>",
      labels: ["a && b"],
      owner: "me",
      __hash: "x"
    };
    const text = await sanitizeModelText(Team as any, input);
    assert.deepStrictEqual(text, {
      displayName: "R&D <team>",
      description: "R&amp;D ",
      labels: ["a && b"],
      owner: "me",
      __hash: "x"
    });
    assert.deepStrictEqual(sanitizeModelInput(Team as any, text), {
      displayName: "R&D <team>",
      description: "R&amp;D ",
      labels: ["a && b"]
    });
    // Sanitizing twice changes nothing: an input already sanitized by the transport can go through it
    assert.deepStrictEqual(await sanitizeModelText(Team as any, { ...text }), text);
    // A class that is not a registered model keeps nothing
    assert.deepStrictEqual(getModelSanitizeModes(class Unknown {}), {});
    assert.deepStrictEqual(await sanitizeModelText(class Unknown {} as any, { displayName: "R&D" }), {
      displayName: "R&amp;D"
    });
  }

  @test
  async sanitizeModes() {
    assert.deepStrictEqual(getSanitizeModes(undefined), {});
    assert.deepStrictEqual(getSanitizeModes("string"), {});
    // The root of an input is not an attribute
    assert.deepStrictEqual(getSanitizeModes({ type: "string", ...NONE }), {});
    const node: any = {
      type: "object",
      properties: {
        label: { type: ["string", "null"], ...NONE },
        // A recursive definition is followed once
        children: { type: "array", items: { $ref: "#/definitions/Node" } },
        // Tuples, nested arrays and records of arrays inherit the opt-out
        pair: { type: "array", items: [{ type: "string" }, { type: "number" }], ...NONE },
        grid: { type: "array", items: { type: "array", items: { type: "string" } }, ...NONE },
        index: { type: "object", additionalProperties: { type: "array", items: { type: "string" } }, ...NONE },
        // ... an object with declared properties does not: each attribute is tagged on its own
        box: {
          type: "object",
          properties: { text: { type: "string" } },
          additionalProperties: { type: "string" },
          ...NONE
        },
        // In a mixed union only a string is kept: the path is listed, an object sent there is sanitized
        mixed: { anyOf: [{ type: "string" }, { type: "object" }], ...NONE },
        loose: { anyOf: [{ type: "string" }, true], ...NONE },
        nothing: { anyOf: [{ type: "null" }], ...NONE },
        either: { oneOf: [{ type: "object", properties: { text: { type: "string", ...NONE } } }, { type: "null" }] },
        // A name that reads as a path or a wildcard stays sanitized
        "a.b": { type: "string", ...NONE },
        "*": { type: "string", ...NONE },
        __private: { type: "string", ...NONE },
        open: { type: "object", additionalProperties: true, ...NONE }
      }
    };
    const schema = { $ref: "#/definitions/Node", definitions: { Node: node } };
    assert.deepStrictEqual(getSanitizeModes(node, schema), {
      label: "none",
      "pair.*": "none",
      "grid.*.*": "none",
      "index.*.*": "none",
      mixed: "none",
      loose: "none",
      "either.text": "none",
      // The name of a property means nothing
      __private: "none",
      // A free-form value has no schema below to name a text: the mode covers it whole
      "open.**": "none"
    });
    assert.deepStrictEqual(await sanitizeInput({ mixed: { html: "<b>x</b>" } }, { modes: { mixed: "none" } }), {
      mixed: { html: "x" }
    });
    // Walked once per schema object
    const fresh = { type: "object", properties: { text: { type: "string", ...NONE } } };
    assert.strictEqual(getSanitizeModes(fresh), getSanitizeModes(fresh));
    // Every mode is listed with its path; `text` and unknown modes are the default, so they are not
    assert.deepStrictEqual(
      getSanitizeModes({
        type: "object",
        properties: {
          a: { type: "string", [SANITIZE_KEYWORD]: "markdown" },
          b: { type: "string", [SANITIZE_KEYWORD]: "html" },
          c: { type: "string", [SANITIZE_KEYWORD]: "text" },
          d: { type: "string", [SANITIZE_KEYWORD]: "wiki" },
          // The first branch of a union naming a mode for a path wins
          e: {
            anyOf: [{ type: "string", [SANITIZE_KEYWORD]: "html" }, { type: "object" }, { type: "string", ...NONE }]
          },
          // A union of texts is one text: its mode is the one of the property, not of a branch
          f: { anyOf: [{ type: "string", ...NONE }, { type: "null" }] }
        }
      }),
      { a: "markdown", b: "html", e: "html" }
    );
    // An endless nesting stops
    const deep: any = { type: "array", ...NONE };
    let cursor = deep;
    for (let i = 0; i < 40; i++) {
      cursor.items = { type: "array" };
      cursor = cursor.items;
    }
    cursor.items = { type: "string" };
    assert.deepStrictEqual(getSanitizeModes({ type: "object", properties: { deep } }), {});
  }

  @test
  async freeFormModes() {
    const schema: any = {
      type: "object",
      properties: {
        // Free-form values: `{}`, an untyped schema, an open object, a record of free-form values
        any: { ...NONE },
        loose: { description: "anything", ...NONE },
        open: { type: "object", additionalProperties: {}, ...NONE },
        files: { type: "object", additionalProperties: { $ref: "#/definitions/Unknown" }, ...NONE },
        // The items of an array inherit the mode, then cover their whole value
        elements: { type: "array", items: {}, ...NONE },
        // The keyword next to a `$ref` is the one of the attribute
        scene: { $ref: "#/definitions/Unknown", ...NONE },
        name: { $ref: "#/definitions/Name", ...NONE },
        // An object with declared properties is still tagged attribute by attribute
        box: { type: "object", properties: { text: { type: "string" }, extra: {} }, ...NONE },
        // ... and its free-form attributes on their own
        drawing: {
          type: "object",
          properties: { appState: { ...NONE }, elements: { type: "array", items: {}, ...NONE } }
        },
        // Not free-form: a closed object, a typed value, a union
        closed: { type: "object", additionalProperties: false, ...NONE },
        count: { type: "number", ...NONE },
        either: { anyOf: [{ type: "number" }, {}], ...NONE }
      },
      definitions: { Unknown: {}, Name: { type: "string" } }
    };
    const modes = getSanitizeModes(schema);
    assert.deepStrictEqual(modes, {
      [`any.${SANITIZE_DEEP}`]: "none",
      "loose.**": "none",
      "open.**": "none",
      "files.**": "none",
      "elements.*.**": "none",
      "scene.**": "none",
      name: "none",
      "drawing.appState.**": "none",
      "drawing.elements.*.**": "none"
    });
    // Every text below the path is kept, at any depth, and the value at the path itself
    assert.deepStrictEqual(
      await sanitizeInput(
        {
          any: "a && <b>",
          scene: { elements: [{ text: "A-->B", nested: [{ label: "<ID>" }] }] },
          elements: ["<i>x</i>", { text: "a < b" }],
          box: { text: "<b>x</b>", extra: { text: "<b>x</b>" } },
          drawing: { appState: { name: "R&D" }, other: "R&D" }
        },
        { modes }
      ),
      {
        any: "a && <b>",
        scene: { elements: [{ text: "A-->B", nested: [{ label: "<ID>" }] }] },
        elements: ["<i>x</i>", { text: "a < b" }],
        box: { text: "x", extra: { text: "x" } },
        drawing: { appState: { name: "R&D" }, other: "R&amp;D" }
      }
    );
    // The keys that could reach a prototype are still dropped below a deep mode
    const unsafe = JSON.parse(`{"any": {"__proto__": {"x": 1}, "ok": "<b>"}}`);
    assert.deepStrictEqual(await sanitizeInput(unsafe, { modes }), { any: { ok: "<b>" } });
    // A mode named for a path below a deep one overrides it; the deepest deep mode wins
    const nested = { "meta.**": "none", "meta.html": "html", "meta.inner.**": "markdown" };
    assert.strictEqual(getSanitizeMode(nested, ["meta"]), "none");
    assert.strictEqual(getSanitizeMode(nested, ["meta", "a", "b"]), "none");
    assert.strictEqual(getSanitizeMode(nested, ["meta", "html"]), "html");
    assert.strictEqual(getSanitizeMode(nested, ["meta", "inner", "x"]), "markdown");
    assert.strictEqual(getSanitizeMode(nested, ["other"]), undefined);
    assert.strictEqual(getSanitizeMode({ "items.*.**": "none" }, ["items", "3", "label"]), "none");
    assert.strictEqual(getSanitizeMode({ "items.*.**": "none" }, ["items"]), undefined);
  }

  /**
   * The micromark tokens of a Markdown source that a renderer would turn into active content
   * @param value - the Markdown source
   * @returns the raw HTML tokens and the destinations with a scheme, as text
   */
  activeContent(value: string): string[] {
    const found: string[] = [];
    for (const [kind, token] of postprocess(
      parse()
        .document()
        .write(preprocess()(value, undefined, true))
    )) {
      const text = value.slice(token.start.offset, token.end.offset);
      if (kind !== "enter") continue;
      if (token.type === "htmlFlow" || token.type === "htmlText") found.push(text);
      if (
        /^(resource|definition)DestinationString$|^autolinkProtocol$/.test(token.type) &&
        !/^(https?|mailto):/.test(text)
      )
        if (/^[^/?#]*:/.test(text)) found.push(text);
    }
    return found;
  }

  @test
  async markdownNeutralizesRawHtmlAndUnsafeLinks() {
    const cases: [string, string][] = [
      // Raw HTML, inline and block: escaped, not removed
      ["a <script>alert(1)</script> b", "a &lt;script>alert(1)&lt;/script> b"],
      ["<script>\n\nalert(1)\n</script>\n\ntext", "&lt;script>\n\nalert(1)\n&lt;/script>\n\ntext"],
      ["<!-- unclosed\n\ntext <b>", "&lt;!-- unclosed\n\ntext &lt;b>"],
      ["<scr<b>ipt>alert(1)</scr</b>ipt>", "<scr&lt;b>ipt>alert(1)</scr&lt;/b>ipt>"],
      ["> <div>x</div>", "> &lt;div>x&lt;/div>"],
      ["- <b>x</b>\n- y", "- &lt;b>x&lt;/b>\n- y"],
      ["Array<string> is a type", "Array&lt;string> is a type"],
      // A fence opened in a blockquote ends with it: the next line is not code
      ["> ```\n<script>alert(1)</script>\n", "> ```\n&lt;script>alert(1)&lt;/script>\n"],
      // Unsafe destinations of links, images and definitions, and unsafe autolinks
      ["[x](javascript:alert(1))", "[x](#)"],
      ["[x](<javascript:alert(1)>)", "[x](<#>)"],
      ["[x](JaVaScRiPt&colon;alert(1))", "[x](#)"],
      ["[x](&#32;javascript:alert(1))", "[x](#)"],
      ["[x](java&Tab;script:alert(1))", "[x](#)"],
      ['[x](vbscript:msgbox(1) "t")', '[x](# "t")'],
      ["![x](data:text/html,x)", "![x](#)"],
      ["[x]: javascript:alert(1)\n\n[x]", "[x]: #\n\n[x]"],
      ["[x]: <javascript:alert(1)> 'title'\n\n[x]", "[x]: <#> 'title'\n\n[x]"],
      ["see <javascript:alert(1)>", "see &lt;javascript:alert(1)>"],
      // What escaping an HTML block reveals is handled by the next pass
      ["<div>\n[x](javascript:alert(1))\n</div>", "&lt;div>\n[x](#)\n&lt;/div>"],
      // Offsets index the text as sent: tabs, CRLF, byte order mark, NUL and astral characters
      ["a\t<b>x</b>\r\n\r\n- i\t<u>\r\n", "a\t&lt;b>x&lt;/b>\r\n\r\n- i\t&lt;u>\r\n"],
      ["﻿<b>bom</b>", "﻿&lt;b>bom&lt;/b>"],
      ["﻿﻿x <b>", "﻿﻿x &lt;b>"],
      ["a\u0000<b>nul</b>", "a\u0000&lt;b>nul&lt;/b>"],
      ["\u{1F600} <i>x</i> \u{1F600} [x](javascript:x)", "\u{1F600} &lt;i>x&lt;/i> \u{1F600} [x](#)"]
    ];
    for (const [source, expected] of cases) {
      const sanitized = await sanitizeMarkdown(source);
      assert.strictEqual(sanitized, expected, JSON.stringify(source));
      assert.deepStrictEqual(this.activeContent(sanitized.replace(/^﻿/, "")), [], JSON.stringify(source));
      // A stored text is sent back by the next update: sanitizing it again changes nothing
      assert.strictEqual(await sanitizeMarkdown(sanitized), sanitized, JSON.stringify(source));
    }
  }

  @test
  async markdownKeepsTheSourceAsWritten() {
    for (const source of [
      // Code is not HTML
      "`<b>` and ``<script>``",
      "```html\n<b>bold</b>\n<script>alert(1)</script>\n```\n",
      "~~~\n<b>\n~~~",
      "text\n\n    <b>indented</b>\n",
      "- item\n\n  ```\n  <b>\n  ```\n",
      // Plain text
      "a < b and b > a",
      "> a quote & more",
      "Tom & Jerry, R&D, a && b, A-->B, Tom <3 Jerry",
      "# Title\n\n* **bold** _em_ ~~strike~~\n\n| a | b |\n| - | - |\n",
      "\\<b> is escaped",
      // Safe autolinks and destinations
      "<https://x.io> <http://x.io/?a=1&b=2> <me@x.io> <mailto:me@x.io>",
      "[x](/rel?a=b:c) [x](#a) [x](?q=a:b) [x](mailto:a@b.c) [x](tel:+33123) [x]() [x](https://x.io/a:b)",
      '[x](HTTPS://x.io) ![i](img/a.png "title")',
      "[x]: https://x.io 'title'\n\n[x] [y][x]",
      ""
    ]) {
      assert.strictEqual(await sanitizeMarkdown(source), source, JSON.stringify(source));
    }
  }

  @test
  async modesThroughAModelOperation() {
    const notes = "# R&D\n\n> a < b && `<b>`\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1)) <https://x.io>";
    const html =
      '<p onclick="x">a <a href="javascript:x" target="_blank">l</a> <img src="x"> <script>x</script> R&D <b>b</b></p>';
    const created = await this.request("POST", "/s/teams", {
      notes,
      content: html,
      description: html,
      pages: ["<b>one</b>", "`<b>`"],
      plain: ["<b>R&D</b>"]
    });
    assert.strictEqual(created.status, 200, JSON.stringify(created.body));
    const stored: any = await Team.ref(created.body.uuid).get();
    // markdown: the source as written, without raw HTML nor unsafe destination
    assert.strictEqual(
      stored.notes,
      "# R&D\n\n> a < b && `<b>`\n\n&lt;script>alert(1)&lt;/script>\n\n[x](#) <https://x.io>"
    );
    assert.deepStrictEqual(stored.pages, ["&lt;b>one&lt;/b>", "`<b>`"]);
    // html: the default allowlist of sanitize-html
    assert.strictEqual(stored.content, '<p>a <a target="_blank">l</a>   R&amp;D <b>b</b></p>');
    // text, the default, and by name on the items of an array tagged otherwise
    assert.strictEqual(stored.description, "a l   R&amp;D b");
    assert.deepStrictEqual(stored.plain, ["R&amp;D"]);
    // The stored text sent back (PATCH) is stored unchanged
    const again = await this.request("PATCH", `/s/teams/${created.body.uuid}`, {
      notes: stored.notes,
      content: stored.content
    });
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    const updated: any = await Team.ref(created.body.uuid).get();
    assert.deepStrictEqual([updated.notes, updated.content], [stored.notes, stored.content]);
    // Outside the operations
    assert.deepStrictEqual(
      await sanitizeModelText(Team as any, { notes: "<b>x</b> & `<i>`", content: "<i>x</i><style>" }),
      {
        notes: "&lt;b>x&lt;/b> & `<i>`",
        content: "<i>x</i>"
      }
    );
    // A value that is not a text is sanitized as text, whatever the mode
    assert.deepStrictEqual(await sanitizeModelText(Team as any, { notes: { md: "<b>x</b>" }, content: ["<b>y</b>"] }), {
      notes: { md: "x" },
      content: ["y"]
    });
  }

  /**
   * A WebdaQL string literal
   * @param value - the text
   * @returns the quoted literal
   */
  quote(value: string): string {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '""')}"`;
  }

  /**
   * Run a client query on the teams over every entry of the query operation
   * @param q - the WebdaQL query
   * @returns the keys of the rows found, per entry: REST PUT (body), REST GET (URL), the operation called directly
   * (what gRPC and MCP do)
   */
  async queryTeams(q: string): Promise<Record<string, string[] | string>> {
    const keys = (res: any) => res.results.map((team: any) => team.uuid).sort();
    const put = await this.request("PUT", "/s/teams", { q });
    const get = await this.request("GET", `/g/teams?q=${encodeURIComponent(q)}`);
    const ctx = await this.context({ query: q });
    const direct = await callOperation(ctx, "Teams.Query").then(
      () => keys(JSON.parse(ctx.getOutput())),
      err => err.message
    );
    return {
      put: put.status === 200 ? keys(put.body) : put.body,
      get: get.status === 200 ? keys(get.body) : get.body,
      direct
    };
  }

  /**
   * Run a client query, expecting the same rows on every entry
   * @param q - the WebdaQL query
   * @returns the keys of the rows found
   */
  async found(q: string): Promise<string[]> {
    const { put, get, direct } = await this.queryTeams(q);
    assert.deepStrictEqual(get, put, `GET and PUT differ for ${q}`);
    assert.deepStrictEqual(direct, put, `the operation and PUT differ for ${q}`);
    assert.ok(Array.isArray(put), `${q}: ${put}`);
    return put as string[];
  }

  @test
  async queryLiteralsFindWhatWasWritten() {
    // For each mode: write a text through the operation, then find it with the same text as a literal
    const texts = [
      "R&D",
      "a < b > c",
      `say "hi" & 'bye'`,
      "<b>x</b> plain",
      "[x](javascript:alert(1)) and [y](https://x.io)",
      "héllo \u{1F600} & ünï",
      "back\\slash & 100%_done"
    ];
    const attributes = { displayName: "none", description: "text", notes: "markdown", content: "html" };
    for (const [attribute, mode] of Object.entries(attributes)) {
      for (const text of texts) {
        const created = await this.request("POST", "/s/teams", { [attribute]: text });
        assert.strictEqual(created.status, 200, `${mode} ${text}: ${JSON.stringify(created.body)}`);
        const rows = await this.found(`${attribute} = ${this.quote(text)}`);
        assert.ok(rows.includes(created.body.uuid), `${mode}: ${text} (stored ${created.body[attribute]})`);
        // ... and not the rows holding another text
        assert.ok(rows.length < 3, `${mode}: ${text} found ${rows.length} rows`);
      }
    }
  }

  @test
  async queryOperatorsAndPaths() {
    const make = async (body: any) => (await this.request("POST", "/s/teams", body)).body.uuid;
    const rd = await make({
      displayName: "R&D <team>",
      description: "R&D <team>",
      labels: ["R&D", "<b>x</b>"],
      pages: ["<b>one</b>"],
      profile: { bio: "A-->B & C", motto: "R&D" }
    });
    const zed = await make({ displayName: "Zed 50% & more", description: "Zed 50% & more" });
    // Comparisons parse on every entry (`<` and `>` were escaped with the body before)
    assert.deepStrictEqual(await this.found("description > 'S'"), [zed]);
    assert.deepStrictEqual(await this.found("displayName < 'S' AND displayName >= 'R'"), [rd]);
    assert.deepStrictEqual(await this.found("displayName != 'R&D <team>' AND displayName != 'Initial'"), [zed]);
    // LIKE: the wildcards and their escapes are kept
    assert.deepStrictEqual(await this.found("description LIKE 'R&%'"), [rd]);
    assert.deepStrictEqual(await this.found("displayName LIKE 'R&D <t_am>'"), [rd]);
    assert.deepStrictEqual(await this.found("description LIKE 'Zed 50\\% &%'"), [zed]);
    assert.deepStrictEqual(await this.found("displayName LIKE '%50\\% & m%'"), [zed]);
    // IN: every string of the list
    assert.deepStrictEqual(await this.found("description IN ['R&D <team>', 'nope', 12]"), [rd]);
    assert.deepStrictEqual(await this.found("displayName IN ['Zed 50% & more', 'R&D <team>']"), [rd, zed].sort());
    // CONTAINS: the mode of the items of the array
    assert.deepStrictEqual(await this.found("labels CONTAINS 'R&D'"), [rd]);
    assert.deepStrictEqual(await this.found("labels CONTAINS '<b>x</b>'"), [rd]);
    assert.deepStrictEqual(await this.found("pages CONTAINS '<b>one</b>'"), [rd]);
    // Nested attributes: each with its own mode
    assert.deepStrictEqual(await this.found("profile.bio = 'A-->B & C'"), [rd]);
    assert.deepStrictEqual(await this.found("profile.motto = 'R&D'"), [rd]);
    // Numbers, booleans and null are not texts
    assert.deepStrictEqual(await this.found("description = 'nothing' OR count = 12 OR nickname IS NULL AND FALSE"), []);
    assert.deepStrictEqual((await this.found("TRUE")).length, 3);
    // A field list chooses what is returned: it is left as it is, the literals of its filter are sanitized
    for (const q of [
      "SELECT description WHERE description = 'R&D <team>'",
      "SELECT description WHERE displayName = 'R&D <team>'"
    ]) {
      assert.deepStrictEqual(await this.found(q), [rd], q);
      const selected = await this.request("PUT", "/s/teams", { q });
      assert.deepStrictEqual(selected.body.results, [{ uuid: rd, description: "R&amp;D " }], q);
    }
    const [changed, rewritten] = await (async () => {
      const validator = new QueryValidator("SELECT description, profile.bio WHERE description = 'R&D' LIMIT 5");
      return [await sanitizeQueryLiterals(Team, validator), validator.toString()];
    })();
    assert.deepStrictEqual(
      [changed, rewritten],
      [true, 'SELECT description, profile.bio WHERE description = "R&amp;D" LIMIT 5']
    );
    // The same refusal everywhere, without the query in it
    assert.deepStrictEqual(await this.queryTeams("description = = '<b>'"), {
      put: "Query syntax error",
      get: "Query syntax error",
      direct: "Query syntax error"
    });
  }

  @test
  async aQueryThatDoesNotParseNeverStartsTheOperation() {
    const events: string[] = [];
    const stops = (["BeforeOperation", "OperationSuccess", "OperationFailure"] as const).map(name =>
      useCoreEvents(`Webda.${name}`, ({ operationId, error }: any) => {
        events.push(`${name} ${operationId}${error ? ` ${error.getResponseCode?.()}` : ""}`);
      })
    );
    try {
      await this.queryTeams("description = ");
      // REST PUT, REST GET and the operation called directly: refused with the input
      assert.deepStrictEqual(events, Array(3).fill("OperationFailure Teams.Query 400"));
      events.length = 0;
      // Not a text: left to the schema of the input
      const ctx = await this.context({ query: 12 });
      await assert.rejects(() => callOperation(ctx, "Teams.Query"), /InvalidInput/);
      assert.deepStrictEqual(events, ["OperationFailure Teams.Query 400"]);
    } finally {
      stops.forEach(stop => stop());
    }
  }

  @test
  async queryLiteralsKeepTheQueryStructureAndTheTokens() {
    for (let i = 0; i < 3; i++) {
      await this.request("POST", "/s/teams", { description: "R&D", displayName: `Team ${i}` });
    }
    const hidden = (await this.request("POST", "/s/teams", { description: "R&D", displayName: "A&B<x>" })).body.uuid;
    // The permission query is written by the application: its literals are compared as they are
    (Team as any).getPermissionQuery = () => ({ query: "displayName != 'A&B<x>'", partial: true });
    try {
      const first = await this.request("PUT", "/s/teams", { q: "description = 'R&D' LIMIT 2" });
      assert.strictEqual(first.body.results.length, 2);
      assert.ok(first.body.continuationToken);
      // The token is bound to the sanitized query: the same client query continues it
      const next = await this.request("PUT", "/s/teams", {
        q: `description = 'R&D' LIMIT 2 OFFSET ${this.quote(first.body.continuationToken)}`
      });
      assert.strictEqual(next.status, 200, JSON.stringify(next.body));
      const all = [...first.body.results, ...next.body.results].map((team: any) => team.uuid);
      assert.strictEqual(new Set(all).size, 3);
      assert.ok(!all.includes(hidden));
      // ... and another query does not
      const other = await this.request("PUT", "/s/teams", {
        q: `description = 'R&D2' LIMIT 2 OFFSET ${this.quote(first.body.continuationToken)}`
      });
      assert.strictEqual(other.status, 400);
      // A literal stays a literal: it cannot add a condition
      assert.deepStrictEqual(await this.found(`description = ${this.quote(`x" OR description = "R&D`)}`), []);
    } finally {
      delete (Team as any).getPermissionQuery;
    }
  }

  @test
  async queryLiteralSanitization() {
    const literals = async (model: any, query: string): Promise<[boolean, string]> => {
      const validator = new QueryValidator(query);
      return [await sanitizeQueryLiterals(model, validator), validator.toString()];
    };
    // Nothing to change: the query is left as it is
    assert.deepStrictEqual(await literals(Team, "displayName = 'R&D' AND count > 1 AND description = 'plain'"), [
      false,
      'displayName = "R&D" AND count > 1 AND description = "plain"'
    ]);
    assert.deepStrictEqual(await literals(Team, ""), [false, ""]);
    assert.deepStrictEqual((await literals(Team, "description = NOW('-1d') OR nickname IS NOT NULL"))[0], false);
    // Each literal with the mode of its attribute
    assert.deepStrictEqual(
      await literals(
        Team,
        "description = 'R&D' OR (notes = '<b>x</b> & y' AND content = '<i>z</i><script>w</script>')"
      ),
      [true, 'description = "R&amp;D" OR ( notes = "&lt;b>x&lt;/b> & y" AND content = "<i>z</i>" )']
    );
    assert.deepStrictEqual(
      await literals(Team, "labels CONTAINS '<b>' AND labels = '<b>x</b>' AND summary IN ['a&b', 1]"),
      [true, 'labels CONTAINS "<b>" AND labels = "x" AND summary IN ["a&amp;b", 1]']
    );
    // A class that is not a registered model: every literal is a text
    assert.deepStrictEqual(await literals(class Unknown {}, "displayName = 'R&D'"), [true, 'displayName = "R&amp;D"']);
    // An expression that compares nothing has no literal
    const constant: any = { getExpression: () => new AndExpression([new BooleanExpression(true)]) };
    assert.strictEqual(await sanitizeQueryLiterals(Team, constant), false);
    // No query at all is the empty query
    assert.strictEqual(
      (await queryModelWithPermissions(Team, undefined as any, await this.context({}))).results.length,
      1
    );
    // The helpers of the write path
    assert.strictEqual(getSanitizeMode(getModelSanitizeModes(Team), ["members", "3", "name"]), "none");
    assert.strictEqual(getSanitizeMode(getModelSanitizeModes(Team), ["members", "3", "role"]), undefined);
    assert.strictEqual(await sanitizeString("<b>R&D</b>"), "R&amp;D");
    assert.strictEqual(await sanitizeString("<b>R&D</b>", "html"), "<b>R&amp;D</b>");
    assert.strictEqual(await sanitizeString("<b>R&D</b>", "none"), "<b>R&D</b>");
  }

  @test
  async inputCache() {
    const body = { title: "R&D", body: "R&D", meta: { title: "R&D" }, list: ["R&D"] };
    const ctx = await this.context(body);
    const plain = await ctx.getInput();
    assert.deepStrictEqual(plain, { title: "R&amp;D", body: "R&amp;D", meta: { title: "R&amp;D" }, list: ["R&amp;D"] });
    assert.strictEqual(await ctx.getInput(), plain, "cached");
    assert.strictEqual(await ctx.getInput({ modes: {} }), plain, "no mode: the same sanitization");
    // Other modes: the body is read again
    const options = { allowedTags: [], allowedAttributes: {} };
    const kept = await ctx.getInput({ ...options, modes: { title: "none", "list.*": "none" } });
    assert.notStrictEqual(kept, plain);
    assert.deepStrictEqual(kept, { title: "R&D", body: "R&amp;D", meta: { title: "R&amp;D" }, list: ["R&D"] });
    assert.strictEqual(await ctx.getInput({ modes: { "list.*": "none", title: "none" } }), kept, "same modes: cached");
    assert.strictEqual(await ctx.getInput(), kept, "a plain read returns the body already read");
    // The same paths with another mode are another body
    const other = await ctx.getInput({ ...options, modes: { title: "markdown", "list.*": "none" } });
    assert.notStrictEqual(other, kept);
    assert.deepStrictEqual(other, kept);
    // An unknown mode is the default sanitization
    assert.deepStrictEqual(await ctx.getInput({ ...options, modes: { title: "wiki" } }), plain);
    // `raw` keeps its meaning: the whole value of a key, read again every time
    const legacy = await ctx.getInput({ allowedTags: [], allowedAttributes: {}, raw: ["meta"] });
    assert.deepStrictEqual(legacy, { title: "R&amp;D", body: "R&amp;D", meta: { title: "R&D" }, list: ["R&amp;D"] });
    assert.notStrictEqual(await ctx.getInput({ modes: {} }), legacy);
    assert.deepStrictEqual(await ctx.getInput({ raw: true }), body);
    // A cleared input stays cleared
    ctx.clearInput();
    assert.deepStrictEqual(await ctx.getInput({ modes: { title: "none" } }), {});
    ctx.reinit();
    assert.deepStrictEqual(await ctx.getInput({ ...options, modes: { title: "none" } }), { ...plain, title: "R&D" });
    // Prototype pollution vectors are dropped, kept texts or not
    const polluted = await sanitizeInput(JSON.parse('{"a":{"__proto__":{"x":1},"constructor":"c","b":"<b>t</b>"}}'), {
      modes: { "a.constructor": "none" }
    });
    assert.deepStrictEqual(Object.keys(polluted.a), ["b"]);
    // So is any key shadowing a member of Object.prototype, at any depth: an object holding `toString` no longer
    // converts to a string, one holding `hasOwnProperty` no longer answers it
    const shadowing = await sanitizeInput(
      JSON.parse(
        '{"toString":"x","ok":"<b>t</b>","map":{"valueOf":1,"hasOwnProperty":"h","isPrototypeOf":{},"toLocaleString":"l","propertyIsEnumerable":1,"__defineGetter__":1,"kept":"k"},"list":[{"toString":"x","n":1}]}'
      )
    );
    assert.deepStrictEqual(shadowing, { ok: "t", map: { kept: "k" }, list: [{ n: 1 }] });
    assert.strictEqual(String(shadowing.map), "[object Object]");
    assert.strictEqual(shadowing.map.hasOwnProperty("kept"), true);
    for (const key of ["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"]) {
      assert.strictEqual(isUnsafeKey(key), true, key);
    }
    for (const key of ["", "name", "tostring", "proto", "length", "then", "toJSON"]) {
      assert.strictEqual(isUnsafeKey(key), false, key);
    }
    assert.deepStrictEqual(
      copyClientInput(
        JSON.parse('{"a":{"toString":"x","constructor":"c","b":[{"valueOf":1,"c":2}]},"__proto__":{"p":1}}')
      ),
      { a: { b: [{ c: 2 }] } }
    );
    assert.strictEqual(await sanitizeInput("<b>text</b>"), "text");
    // The value is not modified: a copy is returned, with the shape it had
    const date = new Date(0);
    const bare = Object.assign(Object.create(null), { html: "<b>x</b>" });
    const received = { list: ["<i>a</i>", { deep: "<u>b</u>" }], bare, date, n: 1, nil: null };
    const copy = await sanitizeInput(received);
    assert.deepStrictEqual(received.list, ["<i>a</i>", { deep: "<u>b</u>" }]);
    assert.deepStrictEqual(copy.list, ["a", { deep: "b" }]);
    assert.ok(Array.isArray(copy.list));
    assert.strictEqual(Object.getPrototypeOf(copy.bare), null);
    assert.strictEqual(copy.bare.html, "x");
    assert.strictEqual(bare.html, "<b>x</b>");
    // What is not JSON (a Date) holds no client text: handed over as it is
    assert.strictEqual(copy.date, date);
    assert.deepStrictEqual([copy.n, copy.nil], [1, null]);
  }
}
