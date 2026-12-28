import * as assert from "assert";
import { suite, test } from "@webda/test";
import { randomInt } from "node:crypto";
import { gzipSync } from "node:zlib";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Application } from "../application/application.js";
import { useApplication } from "../application/hooks.js";
import { Core } from "../core/core.js";
import { FatalInitError } from "../errors/errors.js";
import { SecretString } from "../services/cryptoservice.service.js";
import { WebdaApplicationTest } from "../test/application.js";
import { MemoryStore, MemoryStoreParameters } from "./memory.service.js";

/**
 * A persistence file that cannot be read is never replaced: the start fails
 */
@suite
class MemoryStorePersistenceTest extends WebdaApplicationTest {
  dir: string;
  path: string;

  getTestConfiguration() {
    return { parameters: { ignoreBeans: true }, services: {} };
  }

  async beforeEach() {
    await super.beforeEach();
    this.dir = mkdtempSync(join(tmpdir(), "webda-memory-persistence-"));
    this.path = join(this.dir, "data");
  }

  async afterEach() {
    rmSync(this.dir, { recursive: true, force: true });
    await super.afterEach();
  }

  /**
   * Create a store on the persistence file
   * @param persistence - its persistence parameters
   * @returns the store, not initialized
   */
  store(persistence: any = {}): MemoryStore {
    const store = new MemoryStore(
      "Data",
      new MemoryStoreParameters().load({ persistence: { path: this.path, delay: 0, ...persistence } })
    );
    store.resolve();
    return store;
  }

  /**
   * Write the persistence file of a store with one object
   * @param persistence - its persistence parameters
   * @returns the content of the file
   */
  async write(persistence: any = {}): Promise<Buffer> {
    const store = this.store(persistence);
    await store.init();
    store.storage.set("k1", JSON.stringify({ uuid: "k1", text: "a".repeat(200) }));
    await store.stop();
    return readFileSync(this.path);
  }

  /**
   * Check that a store does not start on the file, nor replaces it
   * @param persistence - its persistence parameters
   * @param message - expected in the error, with the path
   */
  async refused(persistence: any, message: RegExp = /move the file/) {
    const content = readFileSync(this.path);
    const store = this.store(persistence);
    await assert.rejects(
      () => store.init(),
      (err: any) => err instanceof FatalInitError && err.message.includes(this.path) && message.test(err.message)
    );
    await store.stop();
    await assert.rejects(() => store.persist(), /was not loaded/);
    assert.ok(content.equals(readFileSync(this.path)), "the file is unchanged");
    assert.deepStrictEqual(readdirSync(this.dir), ["data"]);
  }

  @test
  async unreadableFiles() {
    for (const compressionLevel of [0, 9]) {
      await this.write({ key: "first", compressionLevel });
      await this.refused({ key: "second", compressionLevel }, /persistence\.key/);
      await this.refused({ compressionLevel });
      rmSync(this.path);
      const plain = await this.write({ compressionLevel });
      await this.refused({ key: "first", compressionLevel });
      // Not written until its end
      writeFileSync(this.path, plain.subarray(0, plain.length - 10));
      await this.refused({ compressionLevel });
      rmSync(this.path);
    }
    // Lines without key, without value, and a file of the former format
    writeFileSync(this.path, '{"k1":');
    await this.refused({}, /unknown format/);
    // The number of the line is given, never its content
    for (const line of [
      "secret",
      "secret\ttext",
      '\t"secret\t{}',
      '\t"secret"',
      '\t"secret"\ttext',
      '\t"secret"\t"text',
      '\t"secret"\t5'
    ]) {
      writeFileSync(this.path, `k1\t{}\n${line}\nk3\t{}\n`);
      await this.refused({}, /^(?!.*(secret|text)).*line 2 cannot be read/);
    }
    writeFileSync(this.path, 'k1\t{}\nk2\t{"secret":');
    await this.refused({}, /^(?!.*secret).*line 2 is incomplete/);
    // Shorter than what an encrypted file starts with
    writeFileSync(this.path, "k1\t{}\n");
    await this.refused({ key: "first" });
  }

  @test
  async missingEnvironmentKey() {
    const env = "WEBDA_TEST_PERSISTENCE_KEY";
    delete process.env[env];
    // Nothing is written without the key
    const store = this.store({ keyEnv: env });
    await assert.rejects(() => store.init(), { code: "PERSISTENCE_KEY_MISSING" });
    await store.stop();
    assert.strictEqual(existsSync(this.path), false);
    await this.write({ key: "first" });
    await this.refused({ keyEnv: env }, new RegExp(env));
    process.env[env] = "second";
    try {
      await this.refused({ keyEnv: env }, new RegExp(env));
    } finally {
      delete process.env[env];
    }
  }

  @test
  async emptyFiles() {
    for (const persistence of [{}, { key: "first" }]) {
      writeFileSync(this.path, "");
      const store = this.store(persistence);
      await store.init();
      assert.strictEqual(store.storage.size, 0);
      // The file of an empty store
      await store.stop();
      await this.store(persistence).init();
    }
  }

  @test
  async contentIsKept() {
    // The former format held strings or objects
    writeFileSync(this.path, JSON.stringify({ k1: '{"uuid":"k1"}', k2: { uuid: "k2" } }));
    let store = this.store();
    await store.init();
    // A character cut between two chunks of the file
    const text = JSON.stringify({ uuid: "k3", text: "a" + "é".repeat(200000) });
    store.storage.set("k3", text);
    store.storage.set("k4", <any>{ uuid: "k4" });
    await store.stop();
    store = this.store({ compressionLevel: 0 });
    await store.init();
    await store.stop();
    store = this.store();
    await store.init();
    assert.deepStrictEqual(
      ["k1", "k2", "k3", "k4"].map(key => store.storage.get(key)),
      ['{"uuid":"k1"}', '{"uuid":"k2"}', text, '{"uuid":"k4"}']
    );
  }

  @test
  async fileInClearWithoutRecord() {
    // Left by a store stopped before its start
    for (const content of [gzipSync(""), "{}", gzipSync("{}")]) {
      writeFileSync(this.path, content);
      const store = this.store({ key: "first" });
      await store.init();
      assert.strictEqual(store.storage.size, 0);
      await store.stop();
      await this.refused({});
      await this.write({ key: "first" });
      rmSync(this.path);
    }
  }

  @test
  async anyKeyIsReadBack() {
    const alphabet = [
      "\t",
      "\n",
      "\r",
      "\\",
      "\0",
      "\x1f",
      "\x7f",
      '"',
      "{",
      "}",
      "a",
      "é",
      "\u2028",
      "\ufeff",
      "\ud83d\ude00",
      "\ud800"
    ];
    const entries: Record<string, string> = Object.fromEntries(
      [
        "",
        "{",
        "\t",
        "\n",
        "\t{",
        '\t"a"\t{',
        "a\tb",
        "a\nb",
        "a\\tb",
        "a\r",
        "__proto__x",
        "é".repeat(100000),
        "\n".repeat(70000)
      ].map(key => [key, JSON.stringify({ uuid: key })])
    );
    for (let i = 0; i < 500; i++) {
      const key = Array.from({ length: randomInt(1, 12) }, () => alphabet[randomInt(alphabet.length)]).join("");
      entries[key] = JSON.stringify({ uuid: key });
    }
    // Values set directly in the storage
    Object.assign(entries, { lines: '{\n  "uuid": "lines"\n}', text: "text", empty: "" });
    // The first line of the file can hold any key
    for (const first of ["", "{", "\t", "a"]) {
      for (const persistence of [{ compressionLevel: 0 }, {}, { key: "first" }]) {
        rmSync(this.path, { force: true });
        const store = this.store(persistence);
        await store.init();
        store.storage.set(first, "{}");
        for (const [key, value] of Object.entries(entries)) {
          store.storage.set(key, value);
        }
        const expected = [...store.storage.entries()];
        await store.stop();
        const reloaded = this.store(persistence);
        await reloaded.init();
        assert.deepStrictEqual([...reloaded.storage.entries()], expected);
      }
    }
  }

  @test
  async formerFiles() {
    // The keys were written as they are
    writeFileSync(this.path, 'a\tb\t{"uuid":"1"}\n\t{"uuid":"2"}\na\\tb\t{"uuid":"3"}\n"c"\t{"uuid":"4"}\n');
    const store = this.store();
    await store.init();
    assert.deepStrictEqual([...store.storage.keys()], ["a\tb", "", "a\\tb", '"c"']);
  }

  @test
  async inaccessibleFiles() {
    const advice = /^(?!.*persistence\.key).*Check the rights/;
    mkdirSync(this.path);
    await assert.rejects(() => this.store().init(), advice);
    rmSync(this.path, { recursive: true });
    // Windows reports a missing file
    if (process.platform !== "win32") {
      writeFileSync(this.path, "");
      await assert.rejects(() => this.store({ path: join(this.path, "file") }).init(), advice);
    }
  }

  @test
  async stopWithoutInit() {
    await this.store().stop();
    assert.strictEqual(existsSync(this.path), false);
    const content = await this.write();
    await this.store().stop();
    assert.ok(content.equals(readFileSync(this.path)));
  }

  @test
  async encryptedKey() {
    const text = "scrypt:local:v2:text";
    await this.write({ key: text });
    const store = this.store({ key: new SecretString(text, "local") });
    await store.init();
    assert.ok(store.storage.get("k1"));
    await store.stop();
    await this.refused({ key: new SecretString("other", "local") });
  }

  @test
  async applicationDoesNotStart() {
    const content = await this.write({ key: "first" });
    const configuration: any = useApplication<Application>().getConfiguration();
    configuration.services = {
      Data: { type: "Webda/MemoryStore", persistence: { path: this.path, key: "second" } }
    };
    const core = new Core(useApplication<Application>());
    await assert.rejects(() => core.init(), FatalInitError);
    await core.stop();
    assert.ok(content.equals(readFileSync(this.path)));
  }
}
