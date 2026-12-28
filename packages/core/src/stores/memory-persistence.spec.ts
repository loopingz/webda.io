import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as crypto from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { WebdaApplicationTest } from "../test/application.js";
import {
  decodePersistedEntry,
  encodePersistedEntry,
  MemoryStore,
  MemoryStoreParameters,
  readLegacyPersistence
} from "./memory.service.js";

/** Keys a persistence file must hold as one entry each */
const HOSTILE_KEYS = [
  'a\nforged\t{"uuid":"forged"}',
  "tab\there",
  "\tleading",
  "line\r\nfeed",
  'quote"and\\backslash',
  "é€😀",
  "",
  "=3"
];

@suite
class MemoryPersistenceTest extends WebdaApplicationTest {
  dir: string;
  count = 0;

  /**
   * A new folder for each test
   */
  async beforeEach() {
    await super.beforeEach();
    this.dir = mkdtempSync(join(tmpdir(), "webda-persistence-"));
  }

  /**
   * Remove the folder of the test
   */
  async afterEach() {
    rmSync(this.dir, { recursive: true, force: true });
    await super.afterEach();
  }

  /**
   * A store persisting to a file of the test folder, not initialized
   * @param persistence - persistence parameters
   * @param file - file name
   * @returns the store
   */
  store(persistence: any = {}, file: string = "data"): MemoryStore {
    const store = new MemoryStore(
      `persisted${this.count++}`,
      new MemoryStoreParameters().load({ persistence: { path: join(this.dir, file), delay: 0, ...persistence } })
    );
    store.resolve();
    return store;
  }

  /**
   * Save entries with one store and read them back with another
   * @param entries - the entries
   * @param persistence - persistence parameters
   * @returns the entries read
   */
  async roundTrip(entries: [string, string][], persistence: any = {}): Promise<[string, string][]> {
    const writer = this.store(persistence);
    await writer.init();
    for (const [key, value] of entries) {
      writer.storage.set(key, value);
    }
    await writer.stop();
    const reader = this.store(persistence);
    await reader.init();
    return [...reader.storage.entries()];
  }

  @test
  entryEncoding() {
    for (const key of HOSTILE_KEYS) {
      for (const value of ['{"uuid":"a"}', "", "not json", "two\nlines", "\tleading tab", '"\\']) {
        const line = encodePersistedEntry(key, value);
        // One line, whatever the key and the value hold
        assert.strictEqual(line.indexOf("\n"), line.length - 1, JSON.stringify([key, value]));
        assert.deepStrictEqual(decodePersistedEntry(line.slice(0, -1)), [key, value]);
      }
    }
    // The JSON text of an object is written as is
    assert.strictEqual(encodePersistedEntry("k", '{"uuid":"k"}'), '"k"\t{"uuid":"k"}\n');
    // A value that is not text is stored as its JSON text
    assert.deepStrictEqual(decodePersistedEntry(encodePersistedEntry("k", { a: 1 }).slice(0, -1)), ["k", '{"a":1}']);
    assert.deepStrictEqual(decodePersistedEntry(encodePersistedEntry("k", undefined).slice(0, -1)), ["k", "null"]);
    for (const line of ["", "no tab", 'k\t{"uuid":"k"}', '"k', '12\t{"a":1}', '"k"\t\t{"a":1}', '"k"\t\tnot json']) {
      assert.throws(() => decodePersistedEntry(line), /malformed entry/, line);
    }
  }

  @test
  async hostileKeysStayOneEntry() {
    const entries = HOSTILE_KEYS.map((key, i) => [key, JSON.stringify({ uuid: key, i })] as [string, string]);
    entries.push(["multi", "two\nlines"]);
    for (const persistence of [
      {},
      { compressionLevel: 0 },
      { key: "secret" },
      { key: "secret", compressionLevel: 0 }
    ]) {
      assert.deepStrictEqual(await this.roundTrip(entries, persistence), entries, JSON.stringify(persistence));
      rmSync(join(this.dir, "data"));
    }
  }

  @test
  async entryDeletedDuringTheSave() {
    const persistence = { compressionLevel: 0 };
    const writer = this.store(persistence);
    await writer.init();
    for (let i = 0; i < 3000; i++) {
      writer.storage.set(`k${i}`, JSON.stringify({ uuid: `k${i}`, text: "x".repeat(100) }));
    }
    const saved = writer.persist();
    writer.storage.delete("k2999");
    await saved;
    const reader = this.store(persistence);
    await reader.init();
    assert.strictEqual(reader.storage.size, 2999);
    assert.strictEqual(reader.storage.has("k2999"), false);
  }

  @test
  async charactersSpanningChunks() {
    // Larger than a stream chunk, with multi-byte characters at every offset
    const entries: [string, string][] = [];
    for (let i = 0; i < 3000; i++) {
      entries.push([`clé-${i}-😀`, JSON.stringify({ uuid: `clé-${i}`, text: "€".repeat(i % 50) })]);
    }
    assert.deepStrictEqual(await this.roundTrip(entries, { compressionLevel: 0 }), entries);
  }

  @test
  async fileIsPrivateAndTagged() {
    const store = this.store({ key: "secret" });
    await store.init();
    store.storage.set("k", '{"uuid":"k","secret":"plain text marker"}');
    await store.stop();
    const file = join(this.dir, "data");
    if (process.platform !== "win32") {
      assert.strictEqual(statSync(file).mode & 0o777, 0o600);
    }
    const content = readFileSync(file);
    const header = content.subarray(0, content.indexOf("\n")).toString();
    assert.match(
      header,
      /^WEBDA-MEMORY-STORE\/2 \{"gzip":true,"cipher":"aes-256-ctr","iv":"[0-9a-f]{32}","salt":"[0-9a-f]{32}"\}$/
    );
    assert.ok(!content.includes("plain text marker"));
    // A second save keeps the salt and draws a new initialization vector
    store.storage.set("k2", "{}");
    await store.persist();
    const second = readFileSync(file);
    const secondHeader = JSON.parse(second.subarray(21, second.indexOf("\n")).toString());
    const firstHeader = JSON.parse(header.substring(21));
    assert.strictEqual(secondHeader.salt, firstHeader.salt);
    assert.notStrictEqual(secondHeader.iv, firstHeader.iv);
    // A plain file is private too
    const plain = this.store({}, "plain");
    plain.storage.set("k", "{}");
    await plain.persist();
    if (process.platform !== "win32") {
      assert.strictEqual(statSync(join(this.dir, "plain")).mode & 0o777, 0o600);
    }
    assert.match(readFileSync(join(this.dir, "plain")).toString("latin1"), /^WEBDA-MEMORY-STORE\/2 \{"gzip":true\}\n/);
  }

  /**
   * Check a store refuses to start on its file, and leaves it as it is
   * @param persistence - persistence parameters
   * @param reason - expected reason
   */
  async assertUnreadable(persistence: any, reason: RegExp) {
    const file = join(this.dir, "data");
    const before = readFileSync(file);
    const store = this.store(persistence);
    await assert.rejects(
      () => store.init(),
      (err: any) => err.code === "PERSISTENCE_UNREADABLE" && reason.test(err.message),
      `${reason}`
    );
    assert.strictEqual(store.storage.size, 0);
    assert.ok(readFileSync(file).equals(before));
  }

  @test
  async changedEncryptedFileIsRefused() {
    const persistence = { key: "secret" };
    await this.roundTrip([["k", '{"uuid":"k","role":"user"}']], persistence);
    const file = join(this.dir, "data");
    const original = readFileSync(file);
    const headerEnd = original.indexOf("\n") + 1;
    // One bit of the content, of the authentication code, of the header
    for (const offset of [headerEnd + 12, original.length - 1, 30]) {
      const changed = Buffer.from(original);
      changed[offset] ^= 1;
      writeFileSync(file, changed);
      await this.assertUnreadable(persistence, /authentication code does not match|malformed header|truncated/);
    }
    // Cut anywhere after the header
    for (const length of [original.length - 1, original.length - 32, headerEnd + 5, headerEnd]) {
      writeFileSync(file, original.subarray(0, length));
      await this.assertUnreadable(persistence, /authentication code does not match|truncated/);
    }
    // Another key
    writeFileSync(file, original);
    await this.assertUnreadable({ key: "other" }, /authentication code does not match/);
    // No key
    await this.assertUnreadable({}, /the file is encrypted: no key is set/);
    // A header without its vector
    const header = JSON.parse(original.subarray(21, headerEnd - 1).toString());
    delete header.iv;
    writeFileSync(
      file,
      Buffer.concat([Buffer.from(`WEBDA-MEMORY-STORE/2 ${JSON.stringify(header)}\n`), original.subarray(headerEnd)])
    );
    await this.assertUnreadable(persistence, /malformed header/);
    // The file as written still loads
    writeFileSync(file, original);
    const store = this.store(persistence);
    await store.init();
    assert.strictEqual(store.storage.get("k"), '{"uuid":"k","role":"user"}');
  }

  @test
  async truncatedPlainFileIsRefused() {
    const entries: [string, string][] = [
      ["k1", '{"uuid":"k1"}'],
      ["k2", '{"uuid":"k2"}']
    ];
    await this.roundTrip(entries, { compressionLevel: 0 });
    const file = join(this.dir, "data");
    const original = readFileSync(file);
    const text = original.toString();
    const headerEnd = text.indexOf("\n") + 1;
    const cases: [string, RegExp][] = [
      // The count is missing, an entry is cut, an entry is missing
      [text.substring(0, text.lastIndexOf("=")), /truncated/],
      [text.substring(0, text.length - 1), /truncated/],
      [text.substring(0, headerEnd), /truncated/],
      [text.replace('"k2"\t{"uuid":"k2"}\n', ""), /truncated/],
      // Something that is not an entry
      [text.replace('"k2"', "k2"), /malformed entry/],
      [`${text}"k3"\t{}\n`, /data after the end/]
    ];
    for (const [content, reason] of cases) {
      writeFileSync(file, content);
      await this.assertUnreadable({ compressionLevel: 0 }, reason);
    }
    // A compressed file cut short
    rmSync(file);
    await this.roundTrip(entries, {});
    const compressed = readFileSync(file);
    writeFileSync(file, compressed.subarray(0, compressed.length - 4));
    await this.assertUnreadable({}, /./);
    // A plain file while a key is configured
    writeFileSync(file, original);
    await this.assertUnreadable({ key: "secret" }, /not encrypted while a key is configured/);
  }

  @test
  async previousFormatsAreReadThenRewritten() {
    const file = join(this.dir, "data");
    const lines = 'k1\t{"uuid":"k1"}\nk2\t{"uuid":"k2"}\n';
    const expected = [
      ["k1", '{"uuid":"k1"}'],
      ["k2", '{"uuid":"k2"}']
    ];
    const encrypt = (content: Buffer, key: string) => {
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv("aes-256-ctr", crypto.createHash("sha256").update(key).digest(), iv);
      return Buffer.concat([iv, cipher.update(content), cipher.final()]);
    };
    const cases: [Buffer, any][] = [
      [Buffer.from(lines), {}],
      [gzipSync(lines), {}],
      [Buffer.from(JSON.stringify(Object.fromEntries(expected))), {}],
      [encrypt(Buffer.from(lines), "secret"), { key: "secret" }],
      [encrypt(gzipSync(lines), "secret"), { key: "secret" }]
    ];
    for (const [content, persistence] of cases) {
      writeFileSync(file, content);
      const store = this.store(persistence);
      await store.init();
      assert.deepStrictEqual([...store.storage.entries()], expected);
      // Rewritten in the current format as soon as it is read
      assert.ok(readFileSync(file).toString("latin1").startsWith("WEBDA-MEMORY-STORE/2 "));
      const again = this.store(persistence);
      await again.init();
      assert.deepStrictEqual([...again.storage.entries()], expected);
    }
    // The mark of the current format is never read as a previous one
    for (const content of [
      'WEBDA-MEMORY-STORE/2 {"gzip":fal\t{"uuid":"x"}\n',
      'WEBDA-MEMORY-STORE/2 null\t{"uuid":"x"}\n',
      'WEBDA-MEMORY-STORE/2 {"gzip":1}\n',
      'WEBDA-MEMORY-STORE/2 {"gzip":true}'
    ]) {
      writeFileSync(file, content);
      await this.assertUnreadable({}, /malformed header/);
    }
  }

  @test
  async previousFormatLeavesOutBrokenLines() {
    const data = new Map<string, string>();
    assert.strictEqual(readLegacyPersistence('a\nb\t{"x":1}\n\tno key\n\nc\t{"y":2}', data), 2);
    assert.deepStrictEqual(
      [...data.entries()],
      [
        ["b", '{"x":1}'],
        ["c", '{"y":2}']
      ]
    );
    const logger = new MemoryLogger(useWorkerOutput(), "WARN");
    try {
      writeFileSync(join(this.dir, "data"), 'a\nb\t{"x":1}\n');
      const store = this.store();
      await store.init();
      assert.deepStrictEqual([...store.storage.keys()], ["b"]);
      assert.ok(
        logger.getLogs().some(log => /1 lines are not entries and were left out/.test(JSON.stringify(log))),
        "the lines left out are reported"
      );
    } finally {
      logger.close();
    }
  }

  @test
  async unreadablePreviousFormatIsRefused() {
    // Not the key it was written with: the content is no file of any format
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv("aes-256-ctr", crypto.createHash("sha256").update("secret").digest(), iv);
    writeFileSync(join(this.dir, "data"), Buffer.concat([iv, cipher.update(gzipSync("k\t{}\n")), cipher.final()]));
    await this.assertUnreadable({}, /./);
    writeFileSync(join(this.dir, "data"), "{ not json");
    await this.assertUnreadable({}, /./);
  }

  @test
  async startsEmptyWithoutFile() {
    const store = this.store({ key: "secret" });
    await store.init();
    assert.strictEqual(store.storage.size, 0);
    assert.strictEqual(existsSync(join(this.dir, "data")), false);
    await store.stop();
    assert.strictEqual(existsSync(join(this.dir, "data")), true);
    const again = this.store({ key: "secret" });
    await again.init();
    assert.strictEqual(again.storage.size, 0);
  }
}
