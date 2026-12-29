import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as crypto from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { runWithInstanceStorage } from "../core/instancestorage.js";
import { FatalInitError } from "../errors/errors.js";
import { SecretString } from "../services/cryptoservice.service.js";
import { WebdaApplicationTest } from "../test/application.js";
import { changeParameters, getStartReads } from "../test/parameterchanges.js";
import { decodePersistedEntry, encodePersistedEntry, MemoryStore, MemoryStoreParameters } from "./memory.service.js";

/**
 * Encrypt as every version does
 * @param content - the content
 * @param key - the configured key
 * @returns the vector and the encrypted content
 */
function encrypt(content: Buffer, key: string): Buffer {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-ctr", crypto.createHash("sha256").update(key).digest(), iv);
  return Buffer.concat([iv, cipher.update(content), cipher.final()]);
}

/**
 * Text of a persistence file
 * @param file - the content of the file
 * @param key - the configured key
 * @returns the text
 */
function open(file: Buffer, key?: string): string {
  if (key) {
    const hash = crypto.createHash("sha256").update(key).digest();
    file = crypto.createDecipheriv("aes-256-ctr", hash, file.subarray(0, 16)).update(file.subarray(16));
  }
  return (file[0] === 0x1f && file[1] === 0x8b ? gunzipSync(file) : file).toString();
}

/**
 * Read a file as the versions without escaping nor end line do
 * @param file - the content of the file
 * @param key - the configured key
 * @returns the entries
 */
function readAsBefore(file: Buffer, key?: string): Map<string, string> {
  const text = open(file, key);
  if (text.startsWith("{")) {
    return new Map(Object.entries(JSON.parse(text)));
  }
  const lines = text.split("\n").slice(0, -1);
  return new Map(lines.map(line => [line.substring(0, line.indexOf("\t")), line.substring(line.indexOf("\t") + 1)]));
}

/**
 * Write a file as the versions without escaping nor end line do
 * @param entries - the entries
 * @param key - the configured key
 * @returns the content of the file
 */
function writeAsBefore(entries: Map<string, string>, key?: string): Buffer {
  const content = gzipSync([...entries].map(([k, v]) => `${k}\t${v}\n`).join(""));
  return key ? encrypt(content, key) : content;
}

/** Keys a persistence file must hold as one entry each */
const HOSTILE_KEYS = [
  'a\nforged\t{"uuid":"forged"}',
  "tab\there",
  "\tleading",
  "line\r\nfeed",
  'quote"and\\backslash',
  "é€😀",
  "",
  "=3",
  "\0=3",
  '\0"escaped"',
  '\0\0"twice"',
  "{brace"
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
        for (const first of [true, false]) {
          const line = encodePersistedEntry(key, value, first);
          // One line, whatever the key and the value hold
          assert.strictEqual(line.indexOf("\n"), line.length - 1, JSON.stringify([key, value]));
          assert.deepStrictEqual(decodePersistedEntry(line.slice(0, -1)), [key, value]);
          assert.ok(!first || !line.startsWith("{"), "the first line never announces a JSON object");
        }
      }
    }
    // An entry is written as it always was
    assert.strictEqual(encodePersistedEntry("k", '{"uuid":"k"}'), 'k\t{"uuid":"k"}\n');
    assert.strictEqual(encodePersistedEntry("{k", "{}"), "{k\t{}\n");
    // A value that is not text is stored as its JSON text
    assert.deepStrictEqual(decodePersistedEntry(encodePersistedEntry("k", { a: 1 }).slice(0, -1)), ["k", '{"a":1}']);
    assert.deepStrictEqual(decodePersistedEntry(encodePersistedEntry("k", undefined).slice(0, -1)), ["k", "null"]);
    for (const line of ["", "no tab", '\t{"uuid":"k"}']) {
      assert.strictEqual(decodePersistedEntry(line), undefined, line);
    }
    // The raw key of an earlier version holding tabs: its JSON text holds none
    for (const key of ["a\tb", "a\t{}", "a\t\t"]) {
      assert.deepStrictEqual(decodePersistedEntry(`${key}\t{"uuid":"x"}`), [key, '{"uuid":"x"}'], JSON.stringify(key));
    }
    assert.deepStrictEqual(decodePersistedEntry("k\tnot\tjson"), ["k", "not\tjson"]);
    // The raw key of an earlier version that only looks escaped
    for (const key of ["\0k", "\0", '\0"k', "\x001", '\0\0"k"']) {
      assert.deepStrictEqual(decodePersistedEntry(`${key}\t{}`), [key, "{}"], JSON.stringify(key));
    }
  }

  @test
  async earlierVersionsReadTheFile() {
    const entries: [string, string][] = [
      ["{first", '{"uuid":"{first"}'],
      ["user@example.com:email", '{"uuid":"é€😀"}'],
      ["a b/c", '{"uuid":"a b/c"}'],
      ['a\nforged\t{"uuid":"forged"}', '{"uuid":"n"}'],
      ["multi", "two\nlines"]
    ];
    for (const key of [undefined, "secret"]) {
      const file = join(this.dir, "data");
      const persistence = key ? { key } : {};
      assert.deepStrictEqual(await this.roundTrip(entries, persistence), entries);
      const before = readAsBefore(readFileSync(file), key);
      assert.strictEqual(before.size, entries.length);
      // Every entry whose key and value they can store is there, under its key
      assert.deepStrictEqual([...before].slice(1, 3), entries.slice(1, 3));
      assert.strictEqual(before.has("forged"), false);
      // What they write back is read again, with their own changes
      before.set("new", '{"uuid":"new"}');
      writeFileSync(file, writeAsBefore(before, key));
      const again = this.store(persistence);
      await again.init();
      assert.deepStrictEqual([...again.storage.entries()], [...entries, ["new", '{"uuid":"new"}']]);
      rmSync(file);
    }
    // An empty store stays an empty store
    const empty = this.store();
    await empty.init();
    await empty.persist();
    assert.strictEqual(readAsBefore(readFileSync(join(this.dir, "data"))).size, 0);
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
  async fileIsPrivate() {
    const file = join(this.dir, "data");
    for (const persistence of [{ key: "secret" }, {}]) {
      const store = this.store(persistence);
      store.storage.set("k", '{"uuid":"k","secret":"plain text marker"}');
      await store.init();
      await store.persist();
      if (process.platform !== "win32") {
        assert.strictEqual(statSync(file).mode & 0o777, 0o600);
      }
      const content = readFileSync(file);
      assert.ok(!content.includes("plain text marker"));
      // A second save draws a new initialization vector
      await store.persist();
      assert.strictEqual(readFileSync(file).subarray(0, 16).equals(content.subarray(0, 16)), !persistence.key);
      rmSync(file);
    }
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
    const file = join(this.dir, "data");
    const persistence = { key: "secret", compressionLevel: 0 };
    await this.roundTrip([["k", '{"uuid":"k","role":"user"}']], persistence);
    const original = readFileSync(file);
    // One bit of an entry, of the count, of the authentication code
    for (const offset of [16 + 20, original.length - 66, original.length - 1]) {
      const changed = Buffer.from(original);
      changed[offset] ^= 1;
      writeFileSync(file, changed);
      await this.assertUnreadable(persistence, /authentication code does not match|truncated/);
    }
    // Cut anywhere, the code left out
    for (const length of [original.length - 1, original.length - 65, 30, 10]) {
      writeFileSync(file, original.subarray(0, length));
      await this.assertUnreadable(persistence, /authentication code does not match|truncated/);
    }
    writeFileSync(file, original);
    await this.assertUnreadable({ key: "other" }, /not encrypted with the configured key/);
    await this.assertUnreadable({}, /encrypted and no key is set/);
    // The file as written still loads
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
    const text = readFileSync(file).toString();
    for (const content of [
      // The end line, an entry is cut, an entry is missing
      text.substring(0, text.length - 1),
      text.substring(0, 5),
      text.replace('k2\t{"uuid":"k2"}\n', ""),
      text.replace("=2", "=3")
    ]) {
      writeFileSync(file, content);
      await this.assertUnreadable({ compressionLevel: 0 }, /truncated/);
    }
    // A compressed file cut short
    rmSync(file);
    await this.roundTrip(entries, {});
    const compressed = readFileSync(file);
    writeFileSync(file, compressed.subarray(0, compressed.length - 4));
    await this.assertUnreadable({}, /./);
    // A plain file while a key is configured
    writeFileSync(file, text);
    await this.assertUnreadable({ key: "secret" }, /not encrypted with the configured key/);
  }

  @test
  async filesOfEarlierVersionsAreReadAndLeftAsTheyAre() {
    const file = join(this.dir, "data");
    const lines = 'k1\t{"uuid":"k1"}\nk2\t{"uuid":"k2"}\n';
    const expected = [
      ["k1", '{"uuid":"k1"}'],
      ["k2", '{"uuid":"k2"}']
    ];
    const json = JSON.stringify(Object.fromEntries(expected));
    const cases: [Buffer, any][] = [
      [Buffer.from(lines), {}],
      [gzipSync(lines), {}],
      [Buffer.from(json), {}],
      [encrypt(Buffer.from(lines), "secret"), { key: "secret" }],
      [encrypt(gzipSync(lines), "secret"), { key: "secret" }],
      [encrypt(gzipSync(json), "secret"), { key: "secret" }]
    ];
    const logger = new MemoryLogger(useWorkerOutput(), "WARN");
    try {
      for (const [content, persistence] of cases) {
        writeFileSync(file, content);
        logger.clear();
        const store = this.store(persistence);
        await store.init();
        assert.deepStrictEqual([...store.storage.entries()], expected);
        assert.ok(readFileSync(file).equals(content), "reading does not write");
        // The content of an encrypted file is not authenticated yet
        assert.strictEqual(/no authentication code/.test(JSON.stringify(logger.getLogs())), !!persistence.key);
        logger.clear();
        await store.persist();
        const again = this.store(persistence);
        await again.init();
        assert.deepStrictEqual([...again.storage.entries()], expected);
        assert.ok(!/no authentication code/.test(JSON.stringify(logger.getLogs())));
      }
    } finally {
      logger.close();
    }
    assert.deepStrictEqual(readdirSync(this.dir), ["data"]);
  }

  @test
  async linesLeftOutAreKeptInACopy() {
    const file = join(this.dir, "data");
    const content = 'a\nb\t{"x":1}\n\tno key\n\nc\t{"y":2}\n';
    writeFileSync(file, content);
    const logger = new MemoryLogger(useWorkerOutput(), "WARN");
    try {
      // Started twice before a save: one copy
      for (let i = 0; i < 2; i++) {
        const store = this.store();
        await store.init();
        assert.deepStrictEqual(
          [...store.storage.entries()],
          [
            ["b", '{"x":1}'],
            ["c", '{"y":2}']
          ]
        );
        if (i) await store.stop();
      }
      const copies = readdirSync(this.dir).filter(name => name !== "data");
      assert.strictEqual(copies.length, 1);
      assert.match(copies[0], /^data\.[0-9a-f]{12}\.bak$/);
      assert.strictEqual(readFileSync(join(this.dir, copies[0])).toString(), content);
      if (process.platform !== "win32") {
        assert.strictEqual(statSync(join(this.dir, copies[0])).mode & 0o777, 0o600);
      }
      const logs = JSON.stringify(logger.getLogs());
      assert.ok(/2 lines of .* are not entries and were left out/.test(logs) && logs.includes(copies[0]), logs);
    } finally {
      logger.close();
    }
  }

  @test
  async unreadableFileOfAnEarlierVersionIsRefused() {
    const file = join(this.dir, "data");
    // Not the key it was written with: the content is no file of any version
    writeFileSync(file, encrypt(gzipSync("k\t{}\n"), "secret"));
    await this.assertUnreadable({}, /./);
    for (const content of ["{ not json", 'k1\t{"uuid":"k1"}\nk2\t{"uu']) {
      writeFileSync(file, content);
      await this.assertUnreadable({}, /./);
    }
  }

  @test
  async emptyFileIsAnEmptyStore() {
    for (const persistence of [{}, { key: "secret" }] as { key?: string }[]) {
      // Never written, or written by an earlier version
      for (const content of [Buffer.alloc(0), writeAsBefore(new Map(), persistence.key)]) {
        writeFileSync(join(this.dir, "data"), content);
        const store = this.store(persistence);
        await store.init();
        assert.strictEqual(store.storage.size, 0);
      }
    }
  }

  @test
  async clearFileWithoutEntryIsAnEmptyStore() {
    const file = join(this.dir, "data");
    // Left by an earlier version that packaged the application without its key
    for (const content of [gzipSync(""), Buffer.from("{}"), gzipSync("{}")]) {
      writeFileSync(file, content);
      const store = this.store({ key: "secret" });
      await store.init();
      assert.strictEqual(store.storage.size, 0);
      await store.stop();
      await this.assertUnreadable({}, /encrypted and no key is set/);
    }
    // Lines without entry are not nothing
    writeFileSync(file, "a line of another program\n");
    await this.assertUnreadable({ key: "secret" }, /truncated|not encrypted/);
  }

  @test
  async errorsDoNotQuoteTheFile() {
    for (const content of ['{"k": private', 'k1\t{}\nk2\t{"private":']) {
      writeFileSync(join(this.dir, "data"), content);
      await this.assertUnreadable({}, /^(?!.*(private|k2)).*(not a JSON object|truncated)/);
    }
  }

  @test
  async objectsOfTheFirstFormat() {
    writeFileSync(join(this.dir, "data"), JSON.stringify({ k1: '{"uuid":"k1"}', k2: { uuid: "k2" } }));
    const store = this.store();
    await store.init();
    assert.deepStrictEqual([...store.storage.values()], ['{"uuid":"k1"}', '{"uuid":"k2"}']);
  }

  @test
  async unreachableFileIsRefused() {
    const file = join(this.dir, "data");
    const advice = (err: any) =>
      err instanceof FatalInitError && /Check the rights/.test(err.message) && !/key/.test(err.message);
    mkdirSync(file);
    await assert.rejects(() => this.store().init(), advice);
    rmSync(file, { recursive: true });
    // Windows reports a missing file
    if (process.platform !== "win32") {
      writeFileSync(file, "");
      await assert.rejects(() => this.store({}, "data/file").init(), advice);
    }
  }

  @test
  async storeThatDidNotStartWritesNothing() {
    const file = join(this.dir, "data");
    const store = this.store({ key: "secret" });
    await store.stop();
    await assert.rejects(() => store.persist(), { code: "PERSISTENCE_NOT_LOADED" });
    assert.strictEqual(existsSync(file), false);
    await this.roundTrip([["k", "{}"]], { key: "secret" });
    const content = readFileSync(file);
    await this.store({ key: "secret" }).stop();
    assert.ok(readFileSync(file).equals(content));
  }

  @test
  async decryptedConfigurationKey() {
    const text = "scrypt:local:v2:text";
    await this.roundTrip([["k", "{}"]], { key: text });
    const store = this.store({ key: new SecretString(text, "local") });
    await store.init();
    assert.strictEqual(store.storage.get("k"), "{}");
    await this.assertUnreadable({ key: new SecretString("other", "local") }, /not encrypted with the configured key/);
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
      '"',
      "{",
      "}",
      "a",
      "é",
      "\u2028",
      "\ufeff",
      "\ud83d\ude00"
    ];
    for (const first of ["", "{", "\t", "\ufeff", "a"]) {
      const entries = new Map([[first, "{}"]]);
      for (let i = 0; i < 300; i++) {
        const length = crypto.randomInt(1, 12);
        const key = Array.from({ length }, () => alphabet[crypto.randomInt(alphabet.length)]).join("");
        entries.set(key, JSON.stringify({ uuid: key }));
      }
      for (const persistence of [{ compressionLevel: 0 }, {}, { key: "secret" }]) {
        rmSync(join(this.dir, "data"), { force: true });
        assert.deepStrictEqual(await this.roundTrip([...entries], persistence), [...entries]);
      }
    }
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

/**
 * The persistence file of an application that starts and stops
 */
@suite
class PersistenceStartTest extends WebdaApplicationTest {
  persistence: any;

  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        Data: { type: "Webda/MemoryStore", persistence: this.persistence },
        Other: {
          type: "Webda/MemoryStore",
          persistence: this.persistence && { ...this.persistence, path: `${this.persistence.path}.other` }
        }
      }
    };
  }

  /**
   * Start and stop an application
   * @param persistence - persistence of its store
   * @param entries - entries to add once started
   * @returns the error that stopped the start, if any
   */
  async run(persistence: any, entries: Record<string, string> = {}): Promise<any> {
    this.persistence = persistence;
    let error: any;
    await runWithInstanceStorage({}, async () => {
      const core = await this.buildWebda();
      try {
        await core.init();
        const store = core.getService("Data" as any) as unknown as MemoryStore;
        for (const [key, value] of Object.entries(entries)) store.storage.set(key, value);
      } catch (err) {
        error = err;
      } finally {
        await core.stop();
      }
    });
    return error;
  }

  @test
  async unreadableFileIsNeverWritten() {
    const dir = mkdtempSync(join(tmpdir(), "webda-start-"));
    const path = join(dir, "data");
    const secret = { path, delay: 1, key: "secret" };
    try {
      assert.strictEqual(await this.run(secret, { k: '{"uuid":"k"}' }), undefined);
      const written = readFileSync(path);
      const other = readFileSync(`${path}.other`);
      const cases: [any, Buffer, string][] = [
        [{ ...secret, key: "wrong" }, written, "PERSISTENCE_UNREADABLE"],
        [{ path, delay: 1 }, written, "PERSISTENCE_UNREADABLE"],
        [{ path, delay: 1, keyEnv: "WEBDA_TEST_NO_SUCH_KEY" }, written, "PERSISTENCE_KEY_MISSING"],
        [secret, written.subarray(0, written.length - 20), "PERSISTENCE_UNREADABLE"]
      ];
      for (const [persistence, content, code] of cases) {
        writeFileSync(path, content);
        const error = await this.run(persistence);
        assert.ok(error instanceof FatalInitError, code);
        assert.strictEqual(error.code, code);
        assert.ok(readFileSync(path).equals(content), `${code} should leave the file as it is`);
        // Nor the file of a store whose turn to load did not come
        assert.ok(readFileSync(`${path}.other`).equals(other));
      }
      // With the right key and file, the entry is still there
      writeFileSync(path, written);
      assert.strictEqual(await this.run(secret, { k2: '{"uuid":"k2"}' }), undefined);
      assert.match(open(readFileSync(path), "secret"), /k\t\{"uuid":"k"\}[^]*k2\t/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  @test
  async aChangedPersistenceKeepsTheOpenedFile() {
    const dir = mkdtempSync(join(tmpdir(), "webda-change-"));
    const path = join(dir, "data");
    this.persistence = { path, delay: 0, key: "secret" };
    const warning =
      "WARN Data may only use the new value of persistence once the application restarts: " +
      "it read it at its start, outside a parameters.with() callback";
    try {
      await runWithInstanceStorage({}, async () => {
        const core = await this.buildWebda();
        try {
          await core.init();
          const store = core.getService("Data" as any) as unknown as MemoryStore;
          assert.ok(getStartReads("Data").includes("persistence"));
          store.storage.set("k", '{"uuid":"k"}');
          const moved = { path: `${path}.moved`, delay: 0, key: "other", compressionLevel: 0 };
          assert.deepStrictEqual(await changeParameters({ Data: { persistence: moved } }), [warning]);
          assert.strictEqual(store.getParameters().persistence.path, moved.path);
          await store.persist();
          assert.strictEqual(existsSync(moved.path), false);
          assert.match(open(readFileSync(path), "secret"), /k\t\{"uuid":"k"\}/);
          // Without persistence in the configuration, the opened file is still written when the store stops
          assert.deepStrictEqual(await changeParameters({ Data: { persistence: null } }), [warning]);
          assert.strictEqual(store.getParameters().persistence, null);
          store.storage.set("k2", '{"uuid":"k2"}');
        } finally {
          await core.stop();
        }
      });
      assert.match(open(readFileSync(path), "secret"), /k\t\{"uuid":"k"\}[^]*k2\t/);
      assert.deepStrictEqual(readdirSync(dir).sort(), ["data", "data.other"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
