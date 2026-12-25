import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { Email, InvalidEmail } from "@webda/models";
import { WebdaApplicationTest } from "../test/application.js";
import { TestApplication } from "../test/objects.js";
import { AssignedEmailFixture, EmailFixture } from "../test/email-fixture.model.js";
import { useService } from "../core/hooks.js";
import { callOperation } from "../core/operations.js";
import { SimpleOperationContext } from "../contexts/simplecontext.js";
import { getSanitizeModes } from "../contexts/sanitize.js";
import { generateModelSchemas, openSession, type JSONSchema7 } from "@webda/content-mapper";
import * as is from "typescript/ast/is";
import { fileURLToPath } from "node:url";

const MODEL = "WebdaTest/EmailFixture";
const ASSIGNED = "WebdaTest/AssignedEmailFixture";

/**
 * The Input schema the build would generate for a class of the fixture file, from its source
 * @param name - the class name
 * @returns the schema
 */
function fixtureInputSchema(name: string): JSONSchema7 {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const session = openSession(`${root}tsconfig.json`, root);
  try {
    const source = session.ctx.program.getSourceFile(`${root}src/test/email-fixture.model.ts`)!;
    const declaration = source.statements.find(
      statement => is.isClassDeclaration(statement) && statement.name?.text === name
    ) as any;
    return generateModelSchemas(declaration, { project: session.ctx.project, checker: session.ctx.checker }).Input;
  } finally {
    session.dispose();
  }
}

@suite
class EmailAttributeTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: {
        EmailStore: { type: "Webda/MemoryStore", models: [MODEL, ASSIGNED] },
        DomainService: { type: "Webda/DomainService" }
      }
    };
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    // Runs the compiler: in the hook, so a failure is reported by the suite rather than as a load error
    const input = fixtureInputSchema("EmailFixture");
    for (const [identifier, clazz] of [
      [MODEL, EmailFixture],
      [ASSIGNED, AssignedEmailFixture]
    ] as const) {
      app.addModel(identifier, clazz, {
        Identifier: identifier,
        Ancestors: [],
        Subclasses: [],
        Relations: {},
        PrimaryKey: ["uuid"],
        Events: [],
        Schemas: identifier === MODEL ? { Input: input } : {},
        Actions: {},
        Import: "",
        Plural: `${identifier.split("/").pop()}s`,
        Reflection: {}
      } as any);
      clazz.registerSerializer(true, identifier);
    }
    // Operations validate against the application schema registry
    app.getSchemas()[MODEL] = input;
    // Expose the fixture as if the application namespace were its own
    const isFinalModel = app.isFinalModel.bind(app);
    app.isFinalModel = (id: string) => id === MODEL || isFinalModel(id);
  }

  /**
   * @returns the raw storage of the store
   */
  get storage(): Map<string, string> {
    return (useService("EmailStore" as any) as any).storage;
  }

  /**
   * Call a model operation of the fixture, as a transport would
   * @param operation - `Create`, `Update` or `Patch`
   * @param body - the request body
   * @param uuid - key of an existing object
   * @returns the HTTP status of the answer, the key of the object written and the error
   */
  async operation(
    operation: string,
    body: any,
    uuid?: string
  ): Promise<{ status: number; uuid?: string; error?: any }> {
    const ctx = new SimpleOperationContext();
    await ctx.init();
    ctx.setInput(Buffer.from(JSON.stringify(body)));
    if (uuid) {
      ctx.setParameters({ uuid });
    }
    try {
      await callOperation(ctx, `EmailFixture.${operation}`);
      return { status: 200, uuid: JSON.parse(ctx.getOutput() as string).uuid };
    } catch (error: any) {
      // What the HTTP server and the REST transport answer
      return { status: error?.getResponseCode?.() ?? 500, error };
    }
  }

  /**
   * @param uuid - key of the row
   * @returns the stored attributes
   */
  stored(uuid: string): any {
    return JSON.parse(this.storage.get(uuid)!).value;
  }

  @test
  async operationsKeepTheAddressCharacters() {
    const body = { email: "A&B@X.com", backup: "O'Brien&Co@X.com" };
    const created = await this.operation("Create", body);
    assert.strictEqual(created.status, 200, created.error?.message);
    const key = created.uuid!;
    assert.strictEqual(this.stored(key).email, "a&b@x.com");
    assert.strictEqual(this.stored(key).backup, "o'brien&co@x.com");
    for (const operation of ["Patch", "Update"]) {
      const res = await this.operation(operation, { email: `${operation}&Co@X.com` }, key);
      assert.strictEqual(res.status, 200, res.error?.message);
      assert.strictEqual(this.stored(key).email, `${operation.toLowerCase()}&co@x.com`);
    }
  }

  @test
  async knownLimitAddressesInArraysAndNestedObjectsAreStoredAsSent() {
    // Known limit, not intended behaviour: no accessor is generated for these shapes, so nothing normalises them
    const created = await this.operation("Create", { others: ["C&D@X.com"], contact: { email: "E&F@X.com" } });
    assert.strictEqual(created.status, 200, created.error?.message);
    assert.deepStrictEqual(this.stored(created.uuid!).others, ["C&D@X.com"]);
    assert.deepStrictEqual(this.stored(created.uuid!).contact, { email: "E&F@X.com" });
  }

  @test
  sanitizationModesOfNullableValueTypes() {
    // The shapes the converter emits under `strictNullChecks`, which this package does not enable (see its spec)
    const modes = getSanitizeModes({
      type: "object",
      properties: {
        rawOrNull: {
          anyOf: [
            { type: "null", const: null },
            { type: "object", "x-webda-sanitize": "none" }
          ]
        },
        emailOrNull: {
          anyOf: [
            { type: "null", const: null },
            { type: "string", format: "email", maxLength: 254 }
          ],
          "x-webda-sanitize": "none"
        }
      }
    });
    assert.deepStrictEqual(modes, { "rawOrNull.**": "none", emailOrNull: "none" });
  }

  @test
  async operationsAnswer400ToAnInvalidAddress() {
    const created = await this.operation("Create", { email: "a@b.co" });
    assert.strictEqual(created.status, 200, created.error?.message);
    const key = created.uuid!;
    const kept = this.storage.get(key);
    const size = this.storage.size;
    for (const [email, caughtBySchema] of [
      ["nope", true],
      ["", true],
      [`${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(58)}.com`, true],
      // Accepted by the `email` format, refused by the setter
      ["+tag@x.com", false],
      ["a@x.123", false]
    ] as const) {
      for (const [operation, uuid] of [
        ["Create", undefined],
        ["Patch", key],
        ["Update", key]
      ] as const) {
        const res = await this.operation(operation, { email }, uuid);
        assert.strictEqual(res.status, 400, `${operation} ${email}: ${res.error?.message}`);
        assert.strictEqual(!(res.error instanceof InvalidEmail), caughtBySchema, `${operation} ${email}`);
        assert.strictEqual(this.storage.size, size, "nothing created");
        assert.strictEqual(this.storage.get(key), kept);
      }
    }
  }

  @test
  async operationsNeverStoreAnUnnormalisedAddress() {
    const size = this.storage.size;
    // The `email` format of the schema refuses the spaces the setter would trim
    const refused = await this.operation("Create", { email: " Jane@X.com " });
    assert.strictEqual(refused.status, 400);
    assert.match(refused.error.message, /InvalidInput: \/email must match format "email"/);
    assert.strictEqual(this.storage.size, size);
    const { uuid } = await this.operation("Create", { email: "Jane@X.com" });
    assert.strictEqual(this.stored(uuid!).email, "jane@x.com");
    for (const operation of ["Patch", "Update"]) {
      assert.strictEqual((await this.operation(operation, { email: " John@X.com " }, uuid)).status, 400);
      assert.strictEqual(this.stored(uuid!).email, "jane@x.com");
    }
  }

  @test
  assignFromString() {
    const m = new EmailFixture() as any;
    m.email = "Jane+A@X.com";
    assert.ok(m.email instanceof Email);
    assert.strictEqual(m.email.toString(), "jane+a@x.com");
    assert.throws(() => (m.email = ""), InvalidEmail);
    assert.strictEqual(m.email.toString(), "jane+a@x.com");
    m.email = undefined;
    assert.strictEqual(m.email, undefined);
    m.backup = null;
    assert.strictEqual(m.backup, null);
  }

  @test
  async roundTrip() {
    const created = await EmailFixture.getRepository().create({ email: "Jane+A@X.com" } as any);
    const row = JSON.parse(this.storage.get(created.getUUID())!);
    assert.strictEqual(row.value.email, "jane+a@x.com");
    assert.strictEqual(row.$serializer?.email, undefined);
    const loaded = await EmailFixture.ref(created.getUUID()).get();
    assert.ok(loaded.email instanceof Email);
    assert.strictEqual(loaded.email.valid, true);
    assert.strictEqual(loaded.email.toString(), "jane+a@x.com");
  }

  @test
  json() {
    const m = new EmailFixture() as any;
    m.email = "Jane+A@X.com";
    assert.strictEqual(JSON.parse(JSON.stringify(m.toJSON())).email, "jane+a@x.com");
    assert.strictEqual((m.toDTO() as any).email, "jane+a@x.com");
  }

  /**
   * Check a legacy invalid value of a stored row loads, is kept on save and is refused on assignment
   * @param uuid - key of the row
   */
  async checkLegacy(uuid: string) {
    const loaded = (await EmailFixture.ref(uuid).get()) as any;
    assert.ok(loaded.email instanceof Email);
    assert.strictEqual(loaded.email.valid, false);
    await EmailFixture.getRepository().update(loaded);
    assert.strictEqual(JSON.parse(this.storage.get(uuid)!).value.email, "Not An Email");
    await EmailFixture.getRepository().patch(uuid, { backup: "a@b.co" } as any);
    assert.strictEqual(JSON.parse(this.storage.get(uuid)!).value.email, "Not An Email");
    assert.throws(() => (loaded.email = "Not An Email"), InvalidEmail);
  }

  @test
  async legacyInvalidPlainRow() {
    this.storage.set("plain", JSON.stringify({ uuid: "plain", __type: MODEL, email: "Not An Email" }));
    await this.checkLegacy("plain");
  }

  @test
  async legacyInvalidSerializedRow() {
    await EmailFixture.getRepository().create({ uuid: "envelope", email: "a@b.co" } as any);
    const row = JSON.parse(this.storage.get("envelope")!);
    row.value.email = "Not An Email";
    this.storage.set("envelope", JSON.stringify(row));
    await this.checkLegacy("envelope");
  }

  @test
  async legacyNonString() {
    for (const [uuid, email] of [
      ["empty", ""],
      ["number", 42]
    ] as const) {
      this.storage.set(uuid, JSON.stringify({ uuid, __type: MODEL, email }));
      const loaded = await EmailFixture.ref(uuid).get();
      assert.strictEqual(loaded.email!.valid, false);
      assert.strictEqual(loaded.email!.toString(), String(email));
      await EmailFixture.getRepository().update(loaded as any);
      assert.strictEqual(JSON.parse(this.storage.get(uuid)!).value.email, email);
      await EmailFixture.getRepository().patch(uuid, { backup: "a@b.co" } as any);
      assert.strictEqual(JSON.parse(this.storage.get(uuid)!).value.email, email);
    }
  }

  @test
  async legacyRowOfAConstructorAssigningModel() {
    this.storage.set("assigned", JSON.stringify({ uuid: "assigned", __type: ASSIGNED, email: "Not An Email" }));
    const loaded = await AssignedEmailFixture.ref("assigned").get();
    assert.strictEqual(loaded.email!.valid, false);
    // Outside of a store read, the same data is refused
    assert.throws(() => AssignedEmailFixture.deserialize({ email: "Not An Email" }), InvalidEmail);
    assert.throws(() => new AssignedEmailFixture({ email: "Not An Email" }), InvalidEmail);
  }

  @test
  async intendedFullUpdateSendingBackALegacyInvalidAddressIsRefused() {
    // Intended: such a row loads and can be saved by the server, but an address sent by a client is always validated
    const uuid = "00000000-0000-4000-8000-000000000001";
    this.storage.set(uuid, JSON.stringify({ uuid, __type: MODEL, email: "Not An Email" }));
    const row = this.storage.get(uuid);
    const refused = await this.operation("Update", { email: "Not An Email" }, uuid);
    assert.strictEqual(refused.status, 400, refused.error?.message);
    assert.match(refused.error.message, /email/, "refused for the address");
    assert.strictEqual(this.storage.get(uuid), row, "the row is unchanged");
    // The way out for the client: a valid address
    const fixed = await this.operation("Update", { email: "Valid@X.com" }, uuid);
    assert.strictEqual(fixed.status, 200, fixed.error?.message);
    assert.strictEqual(this.stored(uuid).email, "valid@x.com");
  }

  @test
  async scopeClosed() {
    this.storage.set("closed", JSON.stringify({ uuid: "closed", __type: MODEL, email: "Not An Email" }));
    await EmailFixture.ref("closed").get();
    assert.throws(() => new Email("bad"), InvalidEmail);
    // A read failing half way closes the scope too
    this.storage.set("boom", JSON.stringify({ uuid: "boom", __type: ASSIGNED, explode: 1 }));
    await assert.rejects(() => AssignedEmailFixture.ref("boom").get(), /explode/);
    assert.throws(() => new Email("bad"), InvalidEmail);
  }

  @test
  async createRefusesInvalid() {
    for (const model of [EmailFixture, AssignedEmailFixture]) {
      for (const email of ["nope", "", 42]) {
        await assert.rejects(() => model.getRepository().create({ uuid: "refused", email } as any), InvalidEmail);
        assert.strictEqual(this.storage.has("refused"), false);
      }
    }
  }

  @test
  loadRefusesInvalid() {
    assert.throws(() => new EmailFixture().load({ email: "nope" } as any), InvalidEmail);
    assert.throws(() => EmailFixture.deserialize({ email: "nope" }, new EmailFixture()), InvalidEmail);
  }

  @test
  async patchRefusesInvalid() {
    const repo = EmailFixture.getRepository();
    await repo.create({ uuid: "patched", email: "a@b.co" } as any);
    const stored = this.storage.get("patched");
    await assert.rejects(() => repo.patch("patched", { email: "nope" } as any), InvalidEmail);
    await assert.rejects(() => EmailFixture.ref("patched").patch({ email: "nope" } as any), InvalidEmail);
    assert.strictEqual(this.storage.get("patched"), stored);
    // A legacy record: the invalid value stays when another attribute is patched, and can be replaced by a valid one
    this.storage.set("old", JSON.stringify({ uuid: "old", __type: MODEL, email: "Not An Email" }));
    await assert.rejects(() => repo.patch("old", { email: "Not An Email" } as any), InvalidEmail);
    await EmailFixture.ref("old").patch({ backup: "c@d.co" } as any);
    assert.strictEqual(JSON.parse(this.storage.get("old")!).value.email, "Not An Email");
    await repo.patch("old", { email: "New@b.co" } as any);
    assert.strictEqual(JSON.parse(this.storage.get("old")!).value.email, "new@b.co");
  }

  @test
  async nestedValuesAreStoredAsStrings() {
    class Holder {
      email = new Email("Held@b.co");
    }
    const shared = new Email("Shared@b.co");
    const m = new EmailFixture() as any;
    m.uuid = "nested";
    m.email = shared;
    m.others = [shared, shared, new Email("Other@b.co")];
    m.contact = { email: shared };
    m.holder = new Holder();
    await EmailFixture.getRepository().create(m);
    const row = JSON.parse(this.storage.get("nested")!);
    assert.deepStrictEqual(row.value.others, ["shared@b.co", "shared@b.co", "other@b.co"]);
    assert.deepStrictEqual(row.value.contact, { email: "shared@b.co" });
    assert.deepStrictEqual(row.value.holder, { email: "held@b.co" });
    assert.strictEqual(row.value.email, "shared@b.co");
    assert.ok(!JSON.stringify(row.$serializer).includes('Email"}'), JSON.stringify(row.$serializer));
    const loaded = (await EmailFixture.ref("nested").get()) as any;
    assert.deepStrictEqual(loaded.others, ["shared@b.co", "shared@b.co", "other@b.co"]);
    assert.deepStrictEqual(loaded.contact, { email: "shared@b.co" });
  }
}
