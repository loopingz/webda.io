import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { Email, InvalidEmail } from "@webda/models";
import { WebdaApplicationTest } from "../test/application.js";
import { TestApplication } from "../test/objects.js";
import { AssignedEmailFixture, EmailFixture } from "../test/email-fixture.model.js";
import { useService } from "../core/hooks.js";

const MODEL = "WebdaTest/EmailFixture";
const ASSIGNED = "WebdaTest/AssignedEmailFixture";

@suite
class EmailAttributeTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: { EmailStore: { type: "Webda/MemoryStore", models: [MODEL, ASSIGNED] } }
    };
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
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
        Schemas: {},
        Actions: {},
        Import: "",
        Plural: `${identifier}s`,
        Reflection: {}
      } as any);
      clazz.registerSerializer(true, identifier);
    }
  }

  /**
   * @returns the raw storage of the store
   */
  get storage(): Map<string, string> {
    return (useService("EmailStore" as any) as any).storage;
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
    }
  }

  @test
  async legacyRowOfAConstructorAssigningModel() {
    this.storage.set("assigned", JSON.stringify({ uuid: "assigned", __type: ASSIGNED, email: "Not An Email" }));
    const loaded = await AssignedEmailFixture.ref("assigned").get();
    assert.strictEqual(loaded.email!.valid, false);
    const direct = AssignedEmailFixture.deserialize({ email: "Not An Email" }) as AssignedEmailFixture;
    assert.strictEqual(direct.email!.valid, false);
    assert.throws(() => new AssignedEmailFixture({ email: "Not An Email" }), InvalidEmail);
  }

  @test
  async scopeClosed() {
    this.storage.set("closed", JSON.stringify({ uuid: "closed", __type: MODEL, email: "Not An Email" }));
    await EmailFixture.ref("closed").get();
    assert.throws(() => new Email("bad"), InvalidEmail);
    // A load failing half way closes the scope too
    assert.throws(
      () =>
        new EmailFixture().load({
          get email(): any {
            throw new Error("boom");
          }
        } as any),
      /boom/
    );
    assert.throws(() => new Email("bad"), InvalidEmail);
  }
}
