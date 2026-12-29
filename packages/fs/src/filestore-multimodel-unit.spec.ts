import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Ident, MemoryRepository, User, useService } from "@webda/core";
import {
  checkConditionalWrites,
  checkPathPatches,
  checkProtectedWrites,
  checkCriticalAttributes,
  WebdaApplicationTest
} from "@webda/core/lib/test";

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "fs-multimodel-"));

/**
 * One FileStore folder holding a single-key model (User) and a composite-key one (Ident)
 */
@suite
class FileStoreMultiModelTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: {
        Files: { type: "Webda/FileStore", folder, models: ["Webda/User", "Webda/Ident"] }
      }
    };
  }

  async beforeEach() {
    for (const f of fs.readdirSync(folder)) fs.rmSync(path.join(folder, f), { force: true });
    await super.beforeEach();
  }

  @test
  async queriesOnlyOwnRecords() {
    const user = await User.create({ email: "a@x.com" } as any);
    const ident = new Ident({ ...Ident.key("a@x.com", "email"), email: "a@x.com" } as any);
    ident.setUser(user.getUUID());
    await Ident.getRepository().create(ident);
    assert.deepStrictEqual(
      (await User.query("")).results.map(u => u.getUUID()),
      [user.getUUID()]
    );
    assert.deepStrictEqual(
      (await Ident.query("")).results.map(i => i.getUUID()),
      ["a@x.com:email"]
    );
  }

  @test
  async protectedWrites() {
    const files = (User.getRepository() as any).repository.storage;
    await checkProtectedWrites(model => new MemoryRepository(model, ["uuid"], undefined, files) as any);
  }

  @test
  async pathPatches() {
    await checkPathPatches(User.getRepository() as any, {
      attribute: "displayName",
      removable: "locale",
      object: "profile"
    });
  }

  @test
  async criticalAttributes() {
    const files = (User.getRepository() as any).repository.storage;
    await checkCriticalAttributes(model => new MemoryRepository(model, ["uuid"], undefined, files) as any);
  }

  @test
  async conditionalWrites() {
    await checkConditionalWrites(User.getRepository() as any, {
      attribute: "displayName",
      removable: "locale",
      counter: "_mfaAttempts",
      collection: "badges"
    });
  }

  @test
  async operationsByKeyOnlyReachOwnRecords() {
    const store: any = useService("Files" as any);
    fs.writeFileSync(path.join(folder, "old.json"), JSON.stringify({ uuid: "old", __type: "Webda/Ident" }));
    const users: any = User.getRepository();
    await assert.rejects(() => users.get("old"), /Not found/);
    assert.strictEqual(await users.exists("old"), false);
    await assert.rejects(() => users.patch("old", { displayName: "x" }));
    await users.delete("old");
    assert.ok(fs.existsSync(path.join(folder, "old.json")));
    // Nor does a user take the file of an ident by changing its key
    await users.create({ uuid: "mover" });
    await assert.rejects(() => users.patch("mover", { uuid: "old" }), /Already exists/);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(folder, "old.json"), "utf-8")).__type, "Webda/Ident");

    // An ident keeps the file name of the earlier versions, unless a user has it
    const idents: any = Ident.getRepository();
    await idents.create(new Ident({ ...Ident.key("a@x.com", "email"), email: "a@x.com" } as any));
    assert.ok([...store.getStorage().keys()].includes("a@x.com:email"));
    await users.create({ uuid: "b@x.com:email" });
    await idents.create(new Ident({ ...Ident.key("b@x.com", "email"), email: "b@x.com" } as any));
    assert.strictEqual((await idents.get("b@x.com:email")).email, "b@x.com");
    assert.strictEqual((await users.get("b@x.com:email")).email, undefined);
    assert.ok([...store.getStorage().keys()].includes("$Webda.Ident$b@x.com:email"));
    await assert.rejects(
      () => users.create({ uuid: "$Webda.Ident$c@x.com:email" }),
      (err: any) => err.code === "RESERVED_KEY"
    );
  }

  @test
  async corruptedOwnFileRejects() {
    await User.create({ email: "b@x.com" } as any);
    fs.writeFileSync(path.join(folder, "broken.json"), "{not json");
    await assert.rejects(() => User.query(""));
  }

  @test
  async v3RecordsLoadAndQuery() {
    // v3 FileStore layout: plain JSON files, idents keyed "<uid>_<provider>"
    const write = (key: string, row: any) => fs.writeFileSync(path.join(folder, `${key}.json`), JSON.stringify(row));
    write("v3user", { uuid: "v3user", __type: "Webda/User", email: "o_ld@x.com", __password: "$2a$10$abc" });
    write("o_ld@x.com_email", {
      uuid: "o_ld@x.com_email",
      __type: "Webda/Ident",
      _type: "email",
      _user: "v3user",
      email: "o_ld@x.com"
    });
    const ident = new Ident({ ...Ident.key("123", "google") } as any);
    ident.setUser("v3user");
    await Ident.getRepository().create(ident);
    // v3 users hydrate as User, the v3 password mapped
    const user: any = await User.ref("v3user").get();
    assert.ok(user instanceof User);
    assert.strictEqual(user.password.__hash, "$2a$10$abc");
    // Ident queries see v3 records as legacy idents instead of throwing
    const results = (await Ident.query("_user = ?", ["v3user"])).results;
    assert.deepStrictEqual(results.map(i => i.getLegacyUID() ?? i.getUUID()).sort(), [
      "123:google",
      "o_ld@x.com_email"
    ]);
    assert.deepStrictEqual(
      (await User.query("")).results.map(u => u.getUUID()),
      ["v3user"]
    );
    // and stay addressable by their v3 key
    assert.ok(await Ident.ref("o_ld@x.com_email" as any).exists());
    await Ident.ref("o_ld@x.com_email" as any).delete();
    assert.ok(!fs.existsSync(path.join(folder, "o_ld@x.com_email.json")));
    assert.ok(fs.existsSync(path.join(folder, "123:google.json")));
  }
}
