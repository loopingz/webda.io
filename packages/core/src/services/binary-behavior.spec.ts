import { ServiceParameters } from "./serviceparameters.js";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as sinon from "sinon";
import { EventEmitter } from "events";
import { PassThrough, Readable } from "stream";
import * as crypto from "crypto";
import * as http from "http";
import * as http2 from "http2";
import * as net from "net";
import { WebdaApplicationTest } from "../test/index.js";
import {
  attachmentDisposition,
  binaryDownloadHeaders,
  safeMediaType,
  streamBinary,
  Binary,
  BinariesImpl,
  BinariesItem,
  BinaryMap,
  BinaryNotFoundError,
  BinaryParameters,
  BinaryService,
  LocalBinaryFile,
  MemoryBinaryFile,
  checkHash,
  normalizeHash,
  normalizeHashes
} from "./binary.service.js";
import { Action } from "../models/decorator.js";
import {
  WEBDA_STORAGE,
  EventRepository,
  MemoryRepository,
  Repositories,
  registerRepository,
  useRepository
} from "@webda/models";
import { useApplication } from "../application/hooks.js";
import { User } from "../models/user.model.js";
import { PhotoHolder, PhotoLike } from "../test/binary-holder.model.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { WebContext } from "../contexts/webcontext.js";
import { HttpContext } from "../contexts/httpcontext.js";
import { runWithContext } from "../contexts/execution.js";
import * as WebdaError from "../errors/errors.js";
import { useCore } from "../core/hooks.js";

/**
 * Phase 2: Binary / BinariesImpl as Behaviors.
 *
 * The full Behavior dispatch path goes Compiler → DomainService.addBehaviorOperations
 * → modelBehaviorAction → @Action method body. The integration end of that
 * pipeline is exercised by the existing `binary*` tests in
 * `domainservice.spec.ts` (still routed through the legacy dispatcher) and
 * by Phase 3's smoke test (which deletes the legacy path).
 *
 * This file focuses on the unit-level claims of Phase 2 plus the @Action
 * method bodies on `Binary` / `BinariesImpl` and the concrete logic on
 * `BinaryService`.
 */

/**
 * Build a stubbed BinaryService whose abstract methods are sinon stubs.
 * Returned as `any` so callers can re-assign individual stubs.
 */
function makeServiceStub(overrides: Partial<Record<string, any>> = {}): any {
  return {
    store: sinon.stub().resolves(),
    checkBinariesCount: sinon.stub(),
    delete: sinon.stub().resolves(),
    get: sinon.stub().resolves(Readable.from(Buffer.from("payload"))),
    putRedirectUrl: sinon.stub().resolves({ url: "https://signed.example/up" }),
    getRedirectUrlFromObject: sinon.stub().resolves(null),
    getFile: sinon.stub().resolves(
      Object.assign(new MemoryBinaryFile(Buffer.from("hello"), { name: "h.txt", mimetype: "text/plain", size: 5 }), {
        hash: "abc",
        challenge: "wb-abc"
      })
    ),
    ...overrides
  };
}

/**
 * Allocate a `Binary` without going through its constructor. The constructor
 * chain (`Binary → BinaryMap → BinaryFile`) calls `this.set(info)` before the
 * subclass field initializers have run, so we hand-roll the `[WEBDA_STORAGE]`
 * slot directly — same trick the transformer's `__hydrateBehaviors` uses.
 *
 * @param parent - { instance, attribute }
 * @param service - the stubbed BinaryService
 * @param state - optional fields to copy onto the instance (hash/size/etc.)
 */
function makeBinary(parent: any, service: any, state: any = {}): Binary {
  const b: any = Object.create(Binary.prototype);
  b[WEBDA_STORAGE] = { service, __parent__: parent, empty: state.hash === undefined };
  // Prime BinaryFile fields if requested.
  Object.assign(b, {
    name: undefined,
    mimetype: "application/octet-stream",
    metadata: {},
    size: 0,
    hash: undefined,
    challenge: undefined,
    ...state
  });
  return b;
}

/**
 * Same as `makeBinary` but for the MANY-cardinality `BinariesImpl`. Calls
 * the constructor (it's safe; Array's constructor with no args yields an
 * empty array) and then stamps the parent slot.
 */
function makeBinaries(parent: any, service: any): BinariesImpl {
  const b: any = new BinariesImpl();
  b[WEBDA_STORAGE] = { service, __parent__: parent };
  return b;
}

/**
 * Make a fake `Storable` for use as a Binary's parent. The action methods
 * only need a `patch(...)` and `getUUID()` accessor — keep it minimal.
 */
function makeFakeParent(): any {
  return {
    uuid: "fake-uuid",
    getUUID: () => "fake-uuid",
    patch: sinon.stub().resolves()
  };
}

/**
 * Run `fn` inside an `OperationContext` with optional input + parameters.
 */
async function runWithCtx<T>(
  ctxOpts: { input?: any; parameters?: any; web?: { uri?: string } } = {},
  fn: (ctx: OperationContext) => Promise<T>
): Promise<T> {
  let ctx: OperationContext;
  if (ctxOpts.web) {
    ctx = new WebContext(new HttpContext("test.webda.io", "GET", ctxOpts.web.uri || "/"));
  } else {
    ctx = new OperationContext();
  }
  await ctx.init();
  if (ctxOpts.parameters) ctx.setParameters(ctxOpts.parameters);
  if (ctxOpts.input !== undefined) {
    const buf = Buffer.from(typeof ctxOpts.input === "string" ? ctxOpts.input : JSON.stringify(ctxOpts.input));
    (ctx as any).getRawInput = async () => buf;
    (ctx as any).getRawInputAsString = async () => buf.toString();
  }
  return runWithContext<Promise<T>>(ctx, () => fn(ctx)) as any;
}

@suite
class BinaryBehaviorTest extends WebdaApplicationTest {
  /**
   * Sanity: `@Action` is a runtime symbol that returns the method untouched.
   */
  @test
  actionDecoratorIsNoop() {
    const fn = function example() {
      return 42;
    };
    // Direct form: @Action used without parens.
    const direct: any = (Action as any)(fn, {
      kind: "method",
      name: "example",
      static: false,
      private: false,
      access: { has: () => true, get: () => fn },
      addInitializer: () => {},
      metadata: {} as any
    });
    assert.strictEqual(direct(), 42, "direct @Action must return the original method");

    // Factory form: @Action({ rest: ... }) — produces a decorator that
    // returns the original method.
    const factory = (Action as any)({ rest: { route: ".", method: "GET" } });
    assert.strictEqual(typeof factory, "function", "factory form must return a decorator");
    const decorated: any = factory(fn, {
      kind: "method",
      name: "example",
      static: false,
      private: false,
      access: { has: () => true, get: () => fn },
      addInitializer: () => {},
      metadata: {} as any
    });
    assert.strictEqual(decorated(), 42, "factory @Action must return the original method");
  }

  /**
   * The 6 Behavior @Action methods on `Binary` are present and callable.
   */
  @test
  binaryHasAllExpectedActionMethods() {
    const proto = Binary.prototype as any;
    for (const m of ["attach", "attachChallenge", "download", "downloadUrl", "delete", "setMetadata"]) {
      assert.strictEqual(typeof proto[m], "function", `Binary.${m} must exist as an instance method`);
    }
  }

  /**
   * Same for `BinariesImpl`. `attach`/`attachChallenge` mirror Binary; the
   * MANY-cardinality variants `get`/`getUrl`/`deleteAt`/`setMetadata` take
   * an `index` first argument.
   */
  @test
  binariesImplHasAllExpectedActionMethods() {
    const proto = BinariesImpl.prototype as any;
    for (const m of ["attach", "attachChallenge", "get", "getUrl", "deleteAt", "setMetadata"]) {
      assert.strictEqual(typeof proto[m], "function", `BinariesImpl.${m} must exist as an instance method`);
    }
  }

  /**
   * The link of a stored object, read by the removal of a usage: a failure is not a missing link
   */
  @test
  async storedLinkAndUnlink() {
    const service: any = Object.create(BinaryService.prototype);
    const repository = new MemoryRepository(User as any, ["uuid"]);
    registerRepository(User as any, repository as any);
    const model = useApplication().getModelId(User as any)!;
    const stored = (hash: string) => service.isStoredLink(model, "holder", "photo", hash);
    assert.strictEqual(await service.isStoredLink("Unknown/Model", "holder", "photo", "abc"), false);
    assert.strictEqual(await stored("abc"), false, "no object");
    const holder: any = await User.create({ uuid: "holder", photo: { hash: "abc" } } as any);
    assert.deepStrictEqual([await stored("abc"), await stored("other")], [true, false]);
    const deleted = sinon.stub(repository, "get").resolves({ photo: { hash: "abc" }, isDeleted: () => true } as any);
    assert.strictEqual(await stored("abc"), false, "soft-deleted object");
    deleted.restore();
    const get = sinon.stub(repository, "get").rejects(new Error("offline"));
    await assert.rejects(() => stored("abc"), /offline/);
    get.restore();
    await service.unlink(holder, "photo", "other");
    assert.strictEqual(await stored("abc"), true, "another content");
    await service.unlink(holder, "photo", "abc");
    assert.strictEqual(await stored("abc"), false);
    // Only the item of a collection
    sinon.stub(service, "isCollection").returns(true);
    const patch = sinon.stub().resolves();
    await service.unlink({ photos: [{ hash: "a" }, { hash: "b" }], patch }, "photos", "a");
    assert.deepStrictEqual(patch.firstCall.args, [{ photos: [{ hash: "b" }] }]);
  }

  /**
   * The Behavior parent reference is read via `WEBDA_STORAGE["__parent__"]`.
   */
  @test
  binaryGetServiceUsesParentSlot() {
    const b = Object.create(Binary.prototype);
    b[WEBDA_STORAGE] = {};
    assert.throws(
      () => (b as any).getService(),
      /parent not yet wired/,
      "Binary.getService must error when no parent is wired"
    );

    const fakeParent = { uuid: "fake" };
    b[WEBDA_STORAGE]["__parent__"] = { instance: fakeParent, attribute: "image" };
    assert.throws(
      () => (b as any).getService(),
      /No binary store found|parent not yet wired/,
      "After wiring parent, getService must look up the BinaryService for it"
    );
  }

  /**
   * Service lookup is cached — once `getService()` resolves, subsequent calls
   * skip the registry walk.
   */
  @test
  binaryGetServiceCaches() {
    const b: any = Object.create(Binary.prototype);
    const service: any = { tag: "stub" };
    b[WEBDA_STORAGE] = { service };
    // No parent slot, but service is already wired — getService must return
    // the cached value without walking the registry.
    assert.strictEqual((b as any).getService(), service);
  }

  /**
   * `BinariesImpl.toJSON()` returns a plain array.
   */
  @test
  binariesImplToJSONReturnsArray() {
    const b = new BinariesImpl();
    const json = b.toJSON();
    assert.ok(Array.isArray(json), "BinariesImpl.toJSON must return a real array");
    assert.strictEqual(json.length, 0, "empty array round-trips correctly");

    (b as any)[WEBDA_STORAGE]["__parent__"] = { instance: { uuid: "fake" }, attribute: "photos" };
    assert.strictEqual(JSON.stringify(b), "[]");
  }

  /**
   * BinariesImpl's `getService` reads the same `__parent__` slot.
   */
  @test
  binariesImplGetServiceUsesParentSlot() {
    const b: any = Object.create(BinariesImpl.prototype);
    b[WEBDA_STORAGE] = {};
    assert.throws(
      () => b.getService(),
      /parent not yet wired/,
      "BinariesImpl.getService must error when no parent is wired"
    );
    b[WEBDA_STORAGE]["__parent__"] = { instance: { uuid: "fake" }, attribute: "photos" };
    assert.throws(
      () => b.getService(),
      /No binary store found|parent not yet wired/,
      "After wiring parent, getService must look up the BinaryService for it"
    );
  }

  /**
   * `Binary.toJSON()` returns undefined when no hash is set, the populated
   * shape otherwise.
   */
  @test
  binaryToJSONShape() {
    const empty: any = Object.create(Binary.prototype);
    empty[WEBDA_STORAGE] = { empty: true };
    assert.strictEqual(empty.toJSON(), undefined, "empty Binary serializes as undefined");

    const populated: any = Object.create(Binary.prototype);
    populated[WEBDA_STORAGE] = { empty: false };
    populated.hash = "abc";
    populated.challenge = "proof-of-possession";
    populated.size = 3;
    // A populated Binary serializes as its file information, without the challenge (the proof of possession)
    assert.deepStrictEqual(populated.toJSON(), {
      hash: "abc",
      size: 3,
      mimetype: undefined,
      metadata: undefined,
      name: undefined
    });
    assert.ok(!JSON.stringify(populated).includes("challenge"));
  }

  /**
   * `Binary.isEmpty()` follows the hash: whatever filled the instance, content is attached when a hash is
   */
  @test
  binaryIsEmpty() {
    const b: any = Object.create(Binary.prototype);
    b[WEBDA_STORAGE] = {};
    assert.strictEqual((b as Binary).isEmpty(), true);
    (b as Binary).set({ name: "n", size: 10, mimetype: "text/plain", hash: "h" } as any);
    assert.strictEqual((b as Binary).isEmpty(), false);
    assert.strictEqual((b as Binary).size, 10);
    (b as Binary).set({} as any);
    assert.strictEqual((b as Binary).isEmpty(), true);
  }

  /**
   * `Binary.set()` is reachable from `BinaryFile`'s constructor before the subclass class-field initializer runs:
   * it must not need the `[WEBDA_STORAGE]` slot (the `__hydrateBehaviors` `new Binary()` path)
   */
  @test
  binarySetSurvivesUndefinedStorageSlot() {
    const b: any = Object.create(Binary.prototype);
    assert.strictEqual(b[WEBDA_STORAGE], undefined);
    (b as Binary).set({ name: "n", size: 1, mimetype: "text/plain", hash: "h" } as any);
    assert.strictEqual((b as Binary).hash, "h");
  }

  /**
   * A value loaded from a store, built as the generated `__hydrateBehaviors` does (`new Binary()`, `Object.assign` of
   * the stored fields, then the parent slot): it is not empty and reads its content through the lazily resolved
   * service, for `get()`, `getAsBuffer()` and `downloadTo()`
   */
  @test
  async binaryHydratedFromStoreReadsContent() {
    const content = Buffer.from("stored");
    const service: any = {
      get: sinon.stub().callsFake(async () => Readable.from([content])),
      downloadTo: sinon.stub().resolves()
    };
    const model: any = { uuid: "m" };
    const stub = sinon.stub(useCore(), "getBinaryStore" as any).returns(service);
    try {
      const b: any = new Binary();
      Object.assign(b, { hash: "h", size: content.length, mimetype: "text/plain", name: "n", metadata: {} });
      b[WEBDA_STORAGE] = b[WEBDA_STORAGE] || {};
      b[WEBDA_STORAGE]["__parent__"] = { instance: model, attribute: "file" };
      assert.strictEqual(b.isEmpty(), false);
      assert.ok((await b.getAsBuffer()).equals(content));
      assert.strictEqual(service.get.firstCall.args[0], b);
      await b.downloadTo("/tmp/out");
      assert.deepStrictEqual(service.downloadTo.firstCall.args, [b, "/tmp/out"]);
      assert.ok(stub.calledWith(model, "file"));
    } finally {
      stub.restore();
    }
  }

  /**
   * A hydrated value without stored content is empty
   */
  @test
  binaryHydratedWithoutContentIsEmpty() {
    const b: any = new Binary();
    b[WEBDA_STORAGE]["__parent__"] = { instance: { uuid: "m" }, attribute: "file" };
    assert.strictEqual(b.isEmpty(), true);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Binary @Action method bodies
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Happy path: `attach()` reads a file from the context, asks the service to
   * store it, and writes the new metadata onto `this`.
   */
  @test
  async binaryAttachStoresAndUpdates() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service);

    await runWithCtx({}, async () => {
      await b.attach();
    });

    assert.strictEqual(service.store.callCount, 1);
    assert.strictEqual(service.store.firstCall.args[0], parent.instance);
    assert.strictEqual(service.store.firstCall.args[1], "image");
    assert.strictEqual(b.hash, "abc", "hash from getFile is propagated to Binary");
  }

  /**
   * Idempotent: when `getFile` returns a file whose hash already matches
   * `this.hash`, `attach()` returns without calling `store`.
   */
  @test
  async binaryAttachSkipsWhenAlreadyLinked() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service, { hash: "abc" });

    await runWithCtx({}, async () => {
      await b.attach();
    });
    assert.strictEqual(service.store.callCount, 0, "store must NOT be called when hash already matches");
  }

  /**
   * Defensive: missing parent slot ⇒ explicit error.
   */
  @test
  async binaryAttachThrowsWithoutParent() {
    const b: any = Object.create(Binary.prototype);
    b[WEBDA_STORAGE] = {};
    await runWithCtx({}, async () => {
      await assert.rejects(() => (b as Binary).attach(), /parent not yet wired/);
    });
  }

  /**
   * `attachChallenge` returns the signed URL and a `done: false` flag.
   */
  @test
  async binaryAttachChallengeReturnsUrl() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service);

    const result = await runWithCtx({}, async () => {
      return b.attachChallenge({ hash: "deadbeef", challenge: "wb-deadbeef" } as any);
    });

    assert.strictEqual(service.putRedirectUrl.callCount, 1);
    assert.strictEqual(result.done, false);
    assert.strictEqual(result.url, "https://signed.example/up");
    assert.ok(typeof result.md5 === "string");
  }

  /**
   * `maxUploadSize` rejects oversized or undeclared sizes; Binary and Binaries.
   */
  @test
  async challengeRejectsTooBig() {
    for (const kind of ["binary", "binaries"]) {
      const parent = { instance: makeFakeParent(), attribute: "image" };
      const service = makeServiceStub({ parameters: { maxUploadSize: 100 } });
      const b: any = kind === "binary" ? makeBinary(parent, service) : makeBinaries(parent, service);
      const base = { hash: "deadbeef", challenge: "wb-deadbeef", name: "x", mimetype: "a/b" };
      await runWithCtx({}, async () => {
        await assert.rejects(() => b.attachChallenge({ ...base, size: 101 } as any), /too big/i);
        await assert.rejects(() => b.attachChallenge({ ...base } as any), /size/i);
        assert.strictEqual(service.putRedirectUrl.callCount, 0);
        await b.attachChallenge({ ...base, size: 100 } as any);
        assert.strictEqual(service.putRedirectUrl.callCount, 1);
      });
    }
  }

  /**
   * No `maxUploadSize` means no size requirement.
   */
  @test
  async challengeNoLimitNoSize() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub({ parameters: {} });
    const b = makeBinary(parent, service);
    await runWithCtx({}, async () => b.attachChallenge({ hash: "deadbeef", challenge: "wb-deadbeef" } as any));
    assert.strictEqual(service.putRedirectUrl.callCount, 1);
  }

  /**
   * Non-finite or negative sizes are rejected, with or without a limit.
   */
  @test
  async challengeRejectsInvalidSize() {
    for (const parameters of [{}, { maxUploadSize: 100 }]) {
      const parent = { instance: makeFakeParent(), attribute: "image" };
      const service = makeServiceStub({ parameters });
      const b = makeBinary(parent, service);
      const base = { hash: "deadbeef", challenge: "wb-deadbeef" };
      await runWithCtx({}, async () => {
        for (const size of [NaN, -1, Infinity, "5"]) {
          await assert.rejects(() => b.attachChallenge({ ...base, size } as any), WebdaError.BadRequest);
        }
      });
      assert.strictEqual(service.putRedirectUrl.callCount, 0);
    }
  }

  /**
   * Hashes are normalised to lower case: the challenge reaches the service in lower case, `complete` compares and
   * forwards the lower-case hash. Binary and Binaries.
   */
  @test
  async hashesNormalisedToLowerCase() {
    for (const kind of ["binary", "binaries"]) {
      const parent = { instance: makeFakeParent(), attribute: "image" };
      const service = makeServiceStub({ completeUpload: sinon.stub().resolves() });
      const b: any = kind === "binary" ? makeBinary(parent, service) : makeBinaries(parent, service);
      await runWithCtx({}, async () => b.attachChallenge({ hash: "DEADBEEF", challenge: "ABCDEF" } as any));
      assert.strictEqual(service.putRedirectUrl.firstCall.args[2].hash, "deadbeef");
      assert.strictEqual(service.putRedirectUrl.firstCall.args[2].challenge, "abcdef");
      await b.complete("ABC");
      assert.deepStrictEqual(service.completeUpload.firstCall.args, [parent.instance, "image", "abc"]);
      if (kind === "binary") {
        b.hash = "abc";
      } else {
        b.push(new BinariesItem(b, { hash: "abc", size: 1, name: "a", mimetype: "text/plain" } as any));
      }
      // Already linked, whatever the case
      await b.complete("ABC");
      assert.strictEqual(service.completeUpload.callCount, 1);
    }
  }

  /**
   * `complete(hash)` asks the service to verify and attach; a no-op when the hash is already linked. Binary and
   * Binaries.
   */
  @test
  async completeDelegatesToService() {
    for (const kind of ["binary", "binaries"]) {
      const parent = { instance: makeFakeParent(), attribute: "image" };
      const service = makeServiceStub({ completeUpload: sinon.stub().resolves() });
      let b: any;
      if (kind === "binary") {
        b = makeBinary(parent, service);
      } else {
        b = makeBinaries(parent, service);
      }
      await b.complete("abc");
      assert.strictEqual(service.completeUpload.callCount, 1);
      assert.deepStrictEqual(service.completeUpload.firstCall.args, [parent.instance, "image", "abc"]);
      // Already linked: nothing to do
      if (kind === "binary") {
        b.hash = "abc";
      } else {
        b.push(new BinariesItem(b, { hash: "abc", size: 1, name: "a", mimetype: "text/plain" } as any));
      }
      await b.complete("abc");
      assert.strictEqual(service.completeUpload.callCount, 1);
    }
    const orphan: any = Object.create(Binary.prototype);
    orphan[WEBDA_STORAGE] = {};
    await assert.rejects(() => (orphan as Binary).complete("abc"), /parent not yet wired/);
    const orphans: any = new BinariesImpl();
    orphans[WEBDA_STORAGE] = {};
    await assert.rejects(() => orphans.complete("abc"), /parent not yet wired/);
  }

  /**
   * Signed URLs use `urlExpiry`; parameters parse maxUploadSize.
   */
  @test
  async urlUsesExpiry() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub({ parameters: { urlExpiry: 3600 } });
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "p", size: 1, name: "p.bin", mimetype: "text/plain" } as any));
    await runWithCtx({}, async () => b.getUrl(0));
    assert.strictEqual(service.getRedirectUrlFromObject.firstCall.args[2], 3600);
    const p = new BinaryParameters().load({ maxUploadSize: "1 KB" });
    assert.strictEqual(p.maxUploadSize, 1024);
    assert.strictEqual(p.urlExpiry, 30);
    // Without a limit of its own a direct upload is still limited
    assert.strictEqual(new BinaryParameters().load({}).maxUploadSize, 100 * 1024 * 1024);
    p.maxUploadSize = undefined;
    assert.strictEqual(p.maxUploadSize, undefined);
  }

  /**
   * `attachChallenge` short-circuits on dedup (already-linked hash).
   */
  @test
  async binaryAttachChallengeShortCircuitsOnMatch() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service, { hash: "deadbeef" });

    const result = await runWithCtx({}, async () => {
      return b.attachChallenge({ hash: "deadbeef", challenge: "wb-deadbeef" } as any);
    });
    // Returns undefined when already linked.
    assert.strictEqual(result, undefined);
    assert.strictEqual(service.putRedirectUrl.callCount, 0);
  }

  /**
   * `attachChallenge` falls back to `context.getInput()` when no body arg.
   */
  @test
  async binaryAttachChallengeReadsInputFallback() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service);

    const result = await runWithCtx({ input: { hash: "feedface", challenge: "wb-feedface" } }, async () => {
      return b.attachChallenge();
    });

    assert.strictEqual(service.putRedirectUrl.callCount, 1);
    assert.ok(result.url);
  }

  /**
   * `download()` 302-redirects when the service returns a signed URL.
   */
  @test
  async binaryDownloadRedirectsToSignedUrl() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    service.getRedirectUrlFromObject = sinon.stub().resolves("https://cdn.example/x");
    const b = makeBinary(parent, service, { hash: "xyz", size: 7, mimetype: "text/plain" });

    await runWithCtx({}, async ctx => {
      await b.download();
      // OperationContext doesn't have writeHead — verify it didn't crash and
      // service was queried.
      assert.strictEqual(service.getRedirectUrlFromObject.callCount, 1);
      assert.strictEqual(service.get.callCount, 0, "no direct stream when redirecting");
    });
  }

  /**
   * `download()` throws NotFound when no hash is set.
   */
  @test
  async binaryDownloadThrowsWhenNoHash() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service);

    await runWithCtx({}, async () => {
      await assert.rejects(() => b.download(), WebdaError.NotFound);
    });
  }

  /**
   * `downloadUrl()` returns `{Location, Map}` JSON, falling back to the
   * absolute URL minus `/url` when the service returns null.
   */
  @test
  async binaryDownloadUrlReturnsLocation() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service, { hash: "xyz" });

    // service returns a real URL — downloadUrl proxies it through.
    service.getRedirectUrlFromObject = sinon.stub().resolves("https://cdn.example/x");
    const direct = await runWithCtx({}, async () => b.downloadUrl());
    assert.strictEqual(direct.Location, "https://cdn.example/x");
    assert.strictEqual(direct.Map, b);

    // service returns null — falls back to context-derived URL on WebContext.
    service.getRedirectUrlFromObject = sinon.stub().resolves(null);
    const fallback = await runWithCtx({ web: { uri: "/posts/1/image/url" } }, async () => b.downloadUrl());
    assert.ok(fallback.Location && !fallback.Location.endsWith("/url"));

    // service returns null on a non-WebContext — Location is undefined.
    service.getRedirectUrlFromObject = sinon.stub().resolves(null);
    const opOnly = await runWithCtx({}, async () => b.downloadUrl());
    assert.strictEqual(opOnly.Location, undefined);
  }

  /**
   * `downloadUrl()` throws NotFound when no hash is set.
   */
  @test
  async binaryDownloadUrlThrowsWhenNoHash() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service);

    await runWithCtx({}, async () => {
      await assert.rejects(() => b.downloadUrl(), WebdaError.NotFound);
    });
  }

  /**
   * `delete(hash)` calls service.delete and clears state.
   */
  @test
  async binaryDeleteHappyPath() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service, { hash: "abc", size: 10 });

    await b.delete("abc");
    assert.strictEqual(service.delete.callCount, 1);
    assert.strictEqual(b.isEmpty(), true);
  }

  /**
   * `delete(hash)` mismatches throws BadRequest, no service call.
   */
  @test
  async binaryDeleteHashMismatch() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service, { hash: "abc" });

    await assert.rejects(() => b.delete("not-the-hash"), WebdaError.BadRequest);
    assert.strictEqual(service.delete.callCount, 0);
  }

  /**
   * `delete()` requires a parent slot.
   */
  @test
  async binaryDeleteRequiresParent() {
    const b: any = Object.create(Binary.prototype);
    b[WEBDA_STORAGE] = {};
    await assert.rejects(() => (b as Binary).delete("abc"), /parent not yet wired/);
  }

  /**
   * `setMetadata(hash, metadata)` updates and patches.
   */
  @test
  async binarySetMetadataHappy() {
    const parentInstance = makeFakeParent();
    const parent = { instance: parentInstance, attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service, { hash: "abc" });

    await runWithCtx({}, async () => {
      await b.setMetadata("abc", { caption: "hi" } as any);
    });
    assert.deepStrictEqual(b.metadata, { caption: "hi" });
    assert.strictEqual(parentInstance.patch.callCount, 1);
    assert.deepStrictEqual(parentInstance.patch.firstCall.args[0], { image: b });
  }

  /**
   * `setMetadata` rejects on hash mismatch.
   */
  @test
  async binarySetMetadataHashMismatch() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service, { hash: "abc" });

    await runWithCtx({}, async () => {
      await assert.rejects(() => b.setMetadata("zzz", {} as any), WebdaError.BadRequest);
    });
  }

  /**
   * `setMetadata` rejects payload over 4 KB.
   */
  @test
  async binarySetMetadataTooBig() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service, { hash: "abc" });
    const fat = { blob: "x".repeat(5000) };

    await runWithCtx({}, async () => {
      await assert.rejects(() => b.setMetadata("abc", fat as any), /too big/);
    });
  }

  /**
   * `setMetadata` reads from context input when no payload arg.
   */
  @test
  async binarySetMetadataReadsContextInput() {
    const parentInstance = makeFakeParent();
    const parent = { instance: parentInstance, attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service, { hash: "abc" });

    await runWithCtx({ input: { tag: "ctx" } }, async () => {
      await (b as any).setMetadata("abc");
    });
    assert.deepStrictEqual(b.metadata, { tag: "ctx" });
  }

  /**
   * `Binary.upload(file)` programmatic API stores and applies the new state.
   */
  @test
  async binaryUploadProgrammatic() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub();
    const b = makeBinary(parent, service);
    const file = new MemoryBinaryFile(Buffer.from("y"), { name: "y.txt", size: 1, hash: "yhash" });

    await b.upload(file);
    assert.strictEqual(service.store.callCount, 1);
    assert.strictEqual(b.hash, "yhash");
  }

  @test
  async binaryUploadRequiresParent() {
    const b: any = Object.create(Binary.prototype);
    b[WEBDA_STORAGE] = {};
    const file = new MemoryBinaryFile(Buffer.from("y"));
    await assert.rejects(() => (b as Binary).upload(file as any), /parent not yet wired/);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // BinariesImpl @Action method bodies
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * `BinariesImpl.attach()` happy path — pushes a fresh item.
   */
  @test
  async binariesAttachPushes() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);

    await runWithCtx({}, async () => {
      await b.attach();
    });
    assert.strictEqual(b.length, 1);
    assert.strictEqual(b[0].hash, "abc");
    assert.strictEqual(service.store.callCount, 1);
  }

  /**
   * Dedup: when an item with the same hash already exists, attach() skips.
   */
  @test
  async binariesAttachDedups() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    // pre-seed an item with the same hash that getFile will produce.
    b.push(new BinariesItem(b, { hash: "abc", size: 5, name: "h.txt", mimetype: "text/plain" } as any));

    await runWithCtx({}, async () => {
      await b.attach();
    });
    assert.strictEqual(b.length, 1, "no new push on dedup");
    assert.strictEqual(service.store.callCount, 0);
  }

  @test
  async binariesAttachRequiresParent() {
    const b: any = Object.create(BinariesImpl.prototype);
    b[WEBDA_STORAGE] = {};
    await runWithCtx({}, async () => {
      await assert.rejects(() => (b as BinariesImpl).attach(), /parent not yet wired/);
    });
  }

  /**
   * `attachChallenge` returns the URL on cache miss.
   */
  @test
  async binariesAttachChallengeReturnsUrl() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);

    const result = await runWithCtx({}, async () => {
      return b.attachChallenge({ hash: "0e", challenge: "wb-0e" } as any);
    });
    assert.strictEqual(result.url, "https://signed.example/up");
    assert.strictEqual(result.done, false);
    assert.ok(typeof result.md5 === "string");
  }

  /**
   * Dedup: existing item with same hash short-circuits.
   */
  @test
  async binariesAttachChallengeDedups() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "0e", size: 1, name: "n", mimetype: "text/plain" } as any));

    const result = await runWithCtx({}, async () => {
      return b.attachChallenge({ hash: "0e", challenge: "wb-0e" } as any);
    });
    assert.strictEqual(result, undefined);
    assert.strictEqual(service.putRedirectUrl.callCount, 0);
  }

  /**
   * `attachChallenge` falls back to context input when body undefined.
   */
  @test
  async binariesAttachChallengeReadsInput() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);

    const result = await runWithCtx({ input: { hash: "f0c7", challenge: "wb-from-ctx" } }, async () => {
      return b.attachChallenge();
    });
    assert.ok(result.url);
  }

  /**
   * The hash of a challenge, or of a completion, names the content in every store: a value that is not a hash is
   * refused (400) before the store is asked anything
   */
  @test
  async challengeAndCompleteRefuseAValueThatIsNotAHash() {
    const service = makeServiceStub({ completeUpload: sinon.stub().resolves() });
    const single = makeBinary({ instance: makeFakeParent(), attribute: "image" }, service);
    const many = makeBinaries({ instance: makeFakeParent(), attribute: "photos" }, service);
    const hostile: any[] = [
      "..",
      "../../escaped",
      "%2e%2e%2fescaped",
      "/etc",
      "abc\0def",
      "..\\escaped",
      "a".repeat(5000),
      "0123456789abcdef0123456789abcdeg",
      ["0123456789abcdef0123456789abcdef"],
      { a: 1 },
      42,
      "",
      null,
      undefined
    ];
    await runWithCtx({ input: "42" }, async () => {
      for (const hash of hostile) {
        for (const target of [single, many]) {
          await assert.rejects(
            () => target.attachChallenge({ hash, challenge: "00", size: 1 } as any),
            WebdaError.BadRequest,
            `challenge ${JSON.stringify(hash)?.substring(0, 30)}`
          );
          await assert.rejects(
            () => target.complete(hash),
            WebdaError.BadRequest,
            `complete ${JSON.stringify(hash)?.substring(0, 30)}`
          );
        }
      }
      // A body that is not an object carries no hash
      await assert.rejects(() => single.attachChallenge(), WebdaError.BadRequest);
      await assert.rejects(() => many.attachChallenge(), WebdaError.BadRequest);
    });
    assert.strictEqual(service.putRedirectUrl.callCount, 0);
    assert.strictEqual(service.completeUpload.callCount, 0);
    // Hexadecimal of any case and of the length of a known digest is a hash
    for (const hash of ["0a", "D41D8CD98F00B204E9800998ECF8427E", "f".repeat(128)]) {
      checkHash(hash);
    }
    assert.throws(() => checkHash("f".repeat(129)), WebdaError.BadRequest);
  }

  /**
   * The index of a collection item is a position: anything else names no item (404 to read, 400 to change)
   */
  @test
  async binariesRefuseAnIndexThatIsNotAPosition() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "0e", size: 1, name: "p.bin", mimetype: "text/plain" } as any));
    const hostile: any[] = [
      "abc",
      "1.5",
      0.5,
      NaN,
      "-1",
      "1e0",
      "0x0",
      " 0",
      "",
      "__proto__",
      "length",
      [0],
      { a: 1 },
      null,
      undefined,
      1,
      "9".repeat(400)
    ];
    await runWithCtx({ input: {} }, async () => {
      for (const index of hostile) {
        const label = `index ${JSON.stringify(index)?.substring(0, 30)}`;
        await assert.rejects(() => b.get(index), WebdaError.NotFound, label);
        await assert.rejects(() => b.getUrl(index), WebdaError.NotFound, label);
        await assert.rejects(() => b.deleteAt(index, "0e"), WebdaError.BadRequest, label);
        await assert.rejects(() => b.setMetadata(index, "0e", {} as any), WebdaError.BadRequest, label);
      }
    });
    assert.strictEqual(service.getRedirectUrlFromObject.callCount, 0);
    assert.strictEqual(service.delete.callCount, 0);
    assert.strictEqual(b.length, 1);
  }

  /**
   * `BinariesImpl.get(index)` 302-redirects when a signed URL is available.
   */
  @test
  async binariesGetRedirects() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    service.getRedirectUrlFromObject = sinon.stub().resolves("https://cdn.example/p");
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "p", size: 1, name: "p.bin", mimetype: "text/plain" } as any));

    await runWithCtx({}, async () => {
      await b.get(0);
    });
    assert.strictEqual(service.getRedirectUrlFromObject.callCount, 1);
  }

  /**
   * Out-of-range index ⇒ NotFound.
   */
  @test
  async binariesGetIndexOutOfRange() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);

    await runWithCtx({}, async () => {
      await assert.rejects(() => b.get(0), WebdaError.NotFound);
      await assert.rejects(() => b.get(-1), WebdaError.NotFound);
    });
  }

  /**
   * String-form index gets parsed.
   */
  @test
  async binariesGetParsesStringIndex() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    service.getRedirectUrlFromObject = sinon.stub().resolves("https://cdn.example/p");
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "p", size: 1, name: "p.bin", mimetype: "text/plain" } as any));

    await runWithCtx({}, async () => {
      await b.get("0" as any);
    });
    assert.strictEqual(service.getRedirectUrlFromObject.callCount, 1);
  }

  /**
   * `getUrl(index)` returns a `{Location, Map}` JSON.
   */
  @test
  async binariesGetUrlReturnsLocation() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    const item = new BinariesItem(b, { hash: "p", size: 1, name: "p.bin", mimetype: "text/plain" } as any);
    b.push(item);

    // Service returns a real URL — getUrl proxies it.
    service.getRedirectUrlFromObject = sinon.stub().resolves("https://cdn.example/p");
    const direct = await runWithCtx({}, async () => b.getUrl(0));
    assert.strictEqual(direct.Location, "https://cdn.example/p");

    // Service returns null on WebContext → derive Location from URL.
    service.getRedirectUrlFromObject = sinon.stub().resolves(null);
    const fb = await runWithCtx({ web: { uri: "/posts/1/photos/0/url" } }, async () => b.getUrl(0));
    assert.ok(fb.Location && !fb.Location.endsWith("/url"));

    // Service returns null on plain OperationContext → undefined.
    service.getRedirectUrlFromObject = sinon.stub().resolves(null);
    const op = await runWithCtx({}, async () => b.getUrl(0));
    assert.strictEqual(op.Location, undefined);
  }

  @test
  async binariesGetUrlOutOfRange() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    await runWithCtx({}, async () => {
      await assert.rejects(() => b.getUrl(0), WebdaError.NotFound);
    });
  }

  /**
   * `deleteAt(index, hash)` happy path.
   */
  @test
  async binariesDeleteAtHappy() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "p1", size: 1, name: "p1", mimetype: "text/plain" } as any));
    b.push(new BinariesItem(b, { hash: "p2", size: 2, name: "p2", mimetype: "text/plain" } as any));

    await b.deleteAt(0, "p1");
    assert.strictEqual(service.delete.callCount, 1);
    assert.strictEqual(b.length, 1);
    assert.strictEqual(b[0].hash, "p2");
  }

  /**
   * `deleteAt` rejects on hash mismatch.
   */
  @test
  async binariesDeleteAtHashMismatch() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "p1", size: 1, name: "p1", mimetype: "text/plain" } as any));

    await assert.rejects(() => b.deleteAt(0, "wrong"), WebdaError.BadRequest);
    assert.strictEqual(service.delete.callCount, 0);
    assert.strictEqual(b.length, 1);
  }

  /**
   * `deleteAt` rejects on out-of-range index.
   */
  @test
  async binariesDeleteAtOutOfRange() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);

    await assert.rejects(() => b.deleteAt(0, "x"), WebdaError.BadRequest);
  }

  @test
  async binariesDeleteAtRequiresParent() {
    const b: any = Object.create(BinariesImpl.prototype);
    b[WEBDA_STORAGE] = {};
    await assert.rejects(() => (b as BinariesImpl).deleteAt(0, "x"), /parent not yet wired/);
  }

  /**
   * `setMetadata(index, hash, meta)` happy path.
   */
  @test
  async binariesSetMetadataHappy() {
    const parentInstance = makeFakeParent();
    const parent = { instance: parentInstance, attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "p", size: 1, name: "p", mimetype: "text/plain" } as any));

    await runWithCtx({}, async () => {
      await b.setMetadata(0, "p", { caption: "yo" } as any);
    });
    assert.deepStrictEqual(b[0].metadata, { caption: "yo" });
    assert.strictEqual(parentInstance.patch.callCount, 1);
  }

  /**
   * `setMetadata` rejects on hash mismatch.
   */
  @test
  async binariesSetMetadataHashMismatch() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "p", size: 1, name: "p", mimetype: "text/plain" } as any));

    await runWithCtx({}, async () => {
      await assert.rejects(() => b.setMetadata(0, "wrong", {} as any), WebdaError.BadRequest);
    });
  }

  /**
   * `setMetadata` rejects payload >4kb.
   */
  @test
  async binariesSetMetadataTooBig() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "p", size: 1, name: "p", mimetype: "text/plain" } as any));

    await runWithCtx({}, async () => {
      await assert.rejects(() => b.setMetadata(0, "p", { x: "y".repeat(5000) } as any), /too big/);
    });
  }

  /**
   * `setMetadata` falls back to context input.
   */
  @test
  async binariesSetMetadataReadsInput() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "p", size: 1, name: "p", mimetype: "text/plain" } as any));

    await runWithCtx({ input: { ctx: 1 } }, async () => {
      await (b as any).setMetadata(0, "p");
    });
    assert.deepStrictEqual(b[0].metadata, { ctx: 1 });
  }

  @test
  async binariesSetMetadataRequiresParent() {
    const b: any = Object.create(BinariesImpl.prototype);
    b[WEBDA_STORAGE] = {};
    await runWithCtx({}, async () => {
      await assert.rejects(() => (b as BinariesImpl).setMetadata(0, "x", {} as any), /parent not yet wired/);
    });
  }

  /**
   * Programmatic `BinariesImpl.upload(file)` calls store and pushes.
   */
  @test
  async binariesUploadProgrammatic() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    const file = new MemoryBinaryFile(Buffer.from("z"), { name: "z", size: 1, hash: "zh" });

    await b.upload(file as any);
    assert.strictEqual(service.store.callCount, 1);
    assert.strictEqual(b.length, 1);
  }

  /**
   * `upload(file, replace)` deletes the replaced item.
   */
  @test
  async binariesUploadProgrammaticWithReplace() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "old", size: 1, name: "old", mimetype: "text/plain" } as any));
    const replace = b[0];
    const file = new MemoryBinaryFile(Buffer.from("z"), { name: "z", size: 1, hash: "zh" });

    await b.upload(file as any, replace);
    assert.strictEqual(service.store.callCount, 1);
    assert.strictEqual(service.delete.callCount, 1, "old item deleted");
  }

  @test
  async binariesUploadRequiresParent() {
    const b: any = Object.create(BinariesImpl.prototype);
    b[WEBDA_STORAGE] = {};
    const file = new MemoryBinaryFile(Buffer.from("z"));
    await assert.rejects(() => (b as BinariesImpl).upload(file as any), /parent not yet wired/);
  }

  /**
   * Programmatic `BinariesImpl.delete(item)` calls service.delete and splices.
   */
  @test
  async binariesDeleteProgrammatic() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "x", size: 1, name: "x", mimetype: "text/plain" } as any));
    const item = b[0];

    await b.delete(item);
    assert.strictEqual(service.delete.callCount, 1);
    assert.strictEqual(b.length, 0);
  }

  /**
   * `delete(item)` of an item not in the collection ⇒ throws.
   */
  @test
  async binariesDeleteProgrammaticMissingItem() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    const orphan: any = { hash: "ghost" };

    await assert.rejects(() => b.delete(orphan), /Item not found/);
  }

  @test
  async binariesDeleteProgrammaticRequiresParent() {
    const b: any = Object.create(BinariesImpl.prototype);
    b[WEBDA_STORAGE] = {};
    const orphan: any = { hash: "ghost" };
    await assert.rejects(() => (b as BinariesImpl).delete(orphan), /parent not yet wired/);
  }

  /**
   * Readonly array methods throw.
   */
  @test
  binariesReadonlyMethodsThrow() {
    const b = new BinariesImpl();
    assert.throws(() => b.pop(), /Readonly/);
    assert.throws(() => b.slice(), /Readonly/);
    assert.throws(() => b.unshift(), /Readonly/);
    assert.throws(() => b.shift(), /Readonly/);
  }

  /**
   * `BinariesImpl.push()` wraps plain objects in BinariesItem.
   */
  @test
  binariesPushWrapsObjects() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push({ hash: "p", size: 1, name: "p", mimetype: "text/plain" } as any);
    assert.strictEqual(b.length, 1);
    assert.ok(b[0] instanceof BinariesItem);

    // existing BinariesItem stays as-is.
    const item = new BinariesItem(b, { hash: "q", size: 1, name: "q", mimetype: "text/plain" } as any);
    b.push(item as any);
    assert.strictEqual(b[1], item);
  }

  /**
   * `BinariesImpl.assign(model, attribute)` populates from existing data.
   */
  @test
  binariesAssignReadsModelAttribute() {
    // We need useCore() to return a Core that has getBinaryStore — stub it.
    const service: any = { tag: "stub-service" };
    const stub = sinon.stub(useCore(), "getBinaryStore" as any).returns(service);
    try {
      const b = new BinariesImpl();
      const fakeModel: any = {
        photos: [
          { hash: "a", size: 1, name: "a", mimetype: "text/plain" },
          { hash: "b", size: 1, name: "b", mimetype: "text/plain" }
        ]
      };
      b.assign(fakeModel, "photos");
      assert.strictEqual(b.length, 2);
      assert.strictEqual(b[0].hash, "a");
      assert.strictEqual((b as any)[WEBDA_STORAGE].service, service);
      assert.strictEqual((b as any)[WEBDA_STORAGE]["__parent__"].instance, fakeModel);
    } finally {
      stub.restore();
    }
  }

  /**
   * `BinariesItem.upload(file)` proxies to parent.upload and updates state.
   */
  @test
  async binariesItemUpload() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "old", size: 1, name: "old", mimetype: "text/plain" } as any));
    const item = b[0];
    const file = new MemoryBinaryFile(Buffer.from("y"), { name: "y", size: 1, hash: "yh" });

    await item.upload(file as any);
    // Replace path was used — our old item is gone, new one in.
    assert.strictEqual(service.store.callCount, 1);
  }

  /**
   * `BinariesItem.delete()` proxies to parent.delete.
   */
  @test
  async binariesItemDelete() {
    const parent = { instance: makeFakeParent(), attribute: "photos" };
    const service = makeServiceStub();
    const b = makeBinaries(parent, service);
    b.push(new BinariesItem(b, { hash: "p", size: 1, name: "p", mimetype: "text/plain" } as any));
    const item = b[0];

    await item.delete();
    assert.strictEqual(service.delete.callCount, 1);
    assert.strictEqual(b.length, 0);
  }

  /**
   * A file stored without mimetype is streamed as `application/octet-stream`.
   */
  @test
  async streamingWithoutMimetype() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub({ get: sinon.stub().callsFake(async () => Readable.from(Buffer.from("raw"))) });
    const stream = async (download: () => Promise<void>) =>
      runWithCtx({}, async ctx => {
        const out = new PassThrough();
        out.resume();
        (ctx as any)._stream = out;
        const writeHead = ((ctx as any).writeHead = sinon.stub());
        await download();
        return writeHead.firstCall.args;
      });
    const expected = [
      200,
      {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": "attachment",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox"
      }
    ];
    const single = makeBinary(parent, service, { hash: "h1", size: 3, mimetype: undefined });
    assert.deepStrictEqual(await stream(() => single.download()), expected);
    const many = makeBinaries(parent, service);
    many.push(new BinariesItem(many, { hash: "h1", size: 3 } as any));
    many[0].mimetype = undefined;
    assert.deepStrictEqual(await stream(() => many.get(0)), expected);
  }

  /**
   * The content type and the name of a binary are chosen by its uploader: streamed by the framework, a binary is
   * a download (never a document of the application origin), its type is not sniffed and its name cannot add a
   * header. Same protection as the signed download links
   */
  @test
  async streamedBinariesAreDownloads() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub({
      get: sinon.stub().callsFake(async () => Readable.from(Buffer.from("<script>1</script>")))
    });
    const stream = async (download: () => Promise<void>) =>
      runWithCtx({ web: { uri: "/posts/1/image" } }, async ctx => {
        let headers: any;
        const out = Object.assign(new PassThrough(), { writeHead: (_code: number, sent: any) => (headers = sent) });
        const chunks: Buffer[] = [];
        out.on("data", c => chunks.push(c));
        (ctx as any)._stream = out;
        await download();
        return { headers, body: Buffer.concat(chunks).toString() };
      });
    const info = { hash: "0a", size: 18, mimetype: "text/html", name: 'a"b\r\nSet-Cookie: x=1\r\n\r\n<html>é.html' };
    const many = makeBinaries(parent, service);
    many.push(new BinariesItem(many, info as any));
    for (const download of [() => makeBinary(parent, service, info).download(), () => many.get(0)]) {
      const { headers, body } = await stream(download);
      assert.strictEqual(body, "<script>1</script>");
      assert.strictEqual(headers["Content-Type"], "text/html");
      assert.strictEqual(headers["X-Content-Type-Options"], "nosniff");
      assert.strictEqual(headers["Content-Security-Policy"], "default-src 'none'; sandbox");
      assert.ok(!("Content-Length" in headers));
      assert.strictEqual(
        headers["Content-Disposition"],
        `attachment; filename="a_bSet-Cookie: x=1<html>_.html"; ` +
          `filename*=UTF-8''a%22bSet-Cookie%3A%20x%3D1%3Chtml%3E%C3%A9.html`
      );
      for (const value of Object.values(headers)) {
        assert.ok(!/[\r\n]/.test(`${value}`), `no line break in ${value}`);
      }
    }
    // Displayable types are downloads too, like the signed links
    for (const mimetype of ["image/svg+xml", "image/png", "application/pdf", "video/mp4", "audio/mpeg"]) {
      const { headers } = await stream(() => makeBinary(parent, service, { ...info, mimetype }).download());
      assert.strictEqual(headers["Content-Type"], mimetype);
      assert.ok(`${headers["Content-Disposition"]}`.startsWith("attachment; "));
    }
  }

  /**
   * The headers reach the client: a binary streamed over a real HTTP response
   */
  @test
  async streamedBinaryHeadersOnTheWire() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const service = makeServiceStub({
      get: sinon.stub().callsFake(async () => Readable.from(Buffer.from("<script>1</script>")))
    });
    const info = { hash: "0a", size: 18, mimetype: "text/html", name: "p.html" };
    const many = makeBinaries(parent, service);
    many.push(new BinariesItem(many, info as any));
    const downloads = [() => makeBinary(parent, service, info).download(), () => many.get(0)];
    const server = http.createServer(async (req, res) => {
      const ctx = new WebContext(new HttpContext("localhost", "GET", req.url), res);
      await ctx.init();
      await runWithContext(ctx, downloads[parseInt(req.url.substring(1))]);
      // Like the HTTP server: a response ended by its operation is left as it is
      if (!res.writableEnded) {
        res.end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      for (const index of [0, 1]) {
        const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/${index}`);
        assert.strictEqual(res.status, 200);
        assert.strictEqual(await res.text(), "<script>1</script>");
        assert.strictEqual(res.headers.get("content-type"), "text/html");
        assert.strictEqual(res.headers.get("x-content-type-options"), "nosniff");
        assert.strictEqual(res.headers.get("content-security-policy"), "default-src 'none'; sandbox");
        assert.strictEqual(
          res.headers.get("content-disposition"),
          `attachment; filename="p.html"; filename*=UTF-8''p.html`
        );
        assert.strictEqual(res.headers.get("content-length"), null);
      }
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }

  /**
   * A content that cannot be read to its end closes the connection, a client that leaves stops the reading: neither
   * is taken for a complete download, neither stops the server
   */
  @test
  async streamedBinaryInterrupted() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    let content: Readable;
    const service = makeServiceStub({ get: sinon.stub().callsFake(async () => content) });
    const outcomes: Promise<void>[] = [];
    const server = http.createServer(async (req, res) => {
      const ctx = new WebContext(new HttpContext("localhost", "GET", req.url), res);
      await ctx.init();
      const outcome = runWithContext(ctx, () =>
        makeBinary(parent, service, { hash: "0a", size: 3, mimetype: "text/plain" }).download()
      ) as Promise<void>;
      outcome.catch(() => {});
      outcomes.push(outcome);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as any).port}/`;
    try {
      content = Readable.from(
        (async function* failing() {
          yield Buffer.from("part");
          throw new Error("disk failure");
        })()
      );
      await assert.rejects(async () => (await fetch(url)).text());
      await assert.rejects(outcomes[0], /disk failure/);

      // Failed before the first byte
      service.get = async () => {
        content = new PassThrough();
        content.destroy(new Error("open failure"));
        return content;
      };
      await assert.rejects(async () => (await fetch(url)).text());
      await assert.rejects(outcomes[1], /open failure/);

      content = new PassThrough();
      (content as PassThrough).write("part");
      service.get = async () => content;
      const abort = new AbortController();
      const res = await fetch(url, { signal: abort.signal });
      assert.strictEqual(res.status, 200);
      abort.abort();
      await outcomes[2];
      assert.ok(content.destroyed);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }

  /**
   * The source of a download is released whatever happens to the response, so its file or connection never stays open
   */
  @test
  async streamedBinaryReleasesItsSource() {
    const context = (output: any): any => ({ writeHead: () => {}, getOutputStream: async () => output });
    const info = { mimetype: "text/plain" };

    // The headers cannot be sent
    let content = new PassThrough();
    await assert.rejects(
      () =>
        streamBinary(
          {
            ...context(undefined),
            getOutputStream: async () => {
              throw new Error("no output");
            }
          },
          info,
          content
        ),
      /no output/
    );
    assert.ok(content.destroyed);

    // The client left before the content was ready, over HTTP/1 or HTTP/2
    const gone = new PassThrough();
    gone.destroy();
    for (const output of [gone, Object.assign(new PassThrough(), { stream: { destroyed: true } })]) {
      content = new PassThrough();
      await streamBinary(context(output), info, content);
      assert.ok(content.destroyed);
    }

    // The source failed while the headers were sent
    content = new PassThrough();
    await assert.rejects(
      () =>
        streamBinary(
          {
            ...context(undefined),
            getOutputStream: async () => {
              content.emit("error", new Error("early failure"));
              return new PassThrough();
            }
          },
          info,
          content
        ),
      /early failure/
    );
    assert.ok(content.destroyed);

    // The source closes before its end, before the transfer or during it: not a complete download
    for (const early of [true, false]) {
      content = new PassThrough();
      content.write("part");
      const output = new PassThrough();
      if (early) {
        content.destroy();
      } else {
        setImmediate(() => content.destroy());
      }
      await assert.rejects(() => streamBinary(context(output), info, content), /closed before its end/);
      assert.ok(output.destroyed);
    }

    // The response fails: the client left, or another error
    for (const code of ["ERR_STREAM_PREMATURE_CLOSE", "EOTHER"]) {
      content = new PassThrough();
      const output = new PassThrough();
      const sent = streamBinary(context(output), info, content);
      setImmediate(() => output.emit("error", Object.assign(new Error("output failure"), { code })));
      if (code === "EOTHER") {
        await assert.rejects(sent, /output failure/);
      } else {
        await sent;
      }
      assert.ok(content.destroyed);
    }
  }

  /**
   * Over real connections: a client gone before the content is ready, an HTTP/2 download cancelled midway, for which
   * Node.js emits `finish`, and an HTTP/2 download whose content fails, which is not a complete one
   */
  @test
  async streamedBinaryCancelledByTheClient() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    let content: PassThrough;
    const service = makeServiceStub();
    let outcome: Promise<void>;
    let started: () => void;
    const listener = async (_req: any, res: any) => {
      const ctx = new WebContext(new HttpContext("localhost", "GET", "/"), res);
      await ctx.init();
      outcome = runWithContext(ctx, () =>
        makeBinary(parent, service, { hash: "0a", mimetype: "text/plain" }).download()
      ) as Promise<void>;
      outcome.catch(() => {});
      started();
    };
    for (const [server, protocol] of [
      [http.createServer(listener), "http1"],
      [http2.createServer(listener), "http2"]
    ] as const) {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as any).port;
      let client: http2.ClientHttp2Session;
      try {
        // Gone before the content is ready
        let requested = new Promise<void>(resolve => (started = resolve));
        let ready: () => void;
        service.get = async () => {
          await new Promise<void>(resolve => (ready = resolve));
          return (content = new PassThrough());
        };
        const closed = new Promise<void>(resolve => {
          server.once("request", (_req: any, res: any) => (res.stream ?? res).once("close", () => resolve()));
        });
        if (protocol === "http1") {
          const socket = net.connect(port, "127.0.0.1");
          socket.on("error", () => {});
          socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
          await requested;
          socket.destroy();
        } else {
          client = http2.connect(`http://127.0.0.1:${port}`);
          const req = client.request({ ":path": "/" });
          req.on("error", () => {});
          req.end();
          await requested;
          req.close(http2.constants.NGHTTP2_CANCEL);
        }
        await closed;
        while (!ready) {
          await new Promise(resolve => setImmediate(resolve));
        }
        ready();
        await outcome;
        assert.ok(content.destroyed, protocol);

        if (protocol === "http2") {
          service.get = async () => {
            content = new PassThrough();
            content.write("part");
            return content;
          };
          // Cancelled midway
          requested = new Promise<void>(resolve => (started = resolve));
          let req = client.request({ ":path": "/" });
          req.on("error", () => {});
          await new Promise(resolve => req.once("data", resolve));
          await requested;
          req.close(http2.constants.NGHTTP2_CANCEL);
          await outcome;
          assert.ok(content.destroyed);
          // The content fails midway
          requested = new Promise<void>(resolve => (started = resolve));
          req = client.request({ ":path": "/" });
          const failed = new Promise(resolve => req.once("error", resolve));
          await new Promise(resolve => req.once("data", resolve));
          await requested;
          content.destroy(new Error("disk failure"));
          await assert.rejects(outcome, /disk failure/);
          assert.ok((await failed) instanceof Error);
        }
      } finally {
        client?.destroy();
        (server as any).closeAllConnections?.();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }
  }

  /**
   * The size stored with a binary was announced by its uploader: it never frames the response. Whatever it says,
   * the client receives one response holding the whole content
   */
  @test
  async streamedBinaryIsNotFramedByTheStoredSize() {
    const parent = { instance: makeFakeParent(), attribute: "image" };
    const content = "abcHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
    const service = makeServiceStub({ get: sinon.stub().callsFake(async () => Readable.from(Buffer.from(content))) });
    const sizes = [3, 0, 500, content.length];
    const server = http.createServer(async (req, res) => {
      const ctx = new WebContext(new HttpContext("localhost", "GET", req.url), res);
      await ctx.init();
      const size = sizes[parseInt(req.url.substring(2))];
      const info = { hash: "0a", size, mimetype: "text/plain", name: "p.txt" };
      const many = makeBinaries(parent, service);
      many.push(new BinariesItem(many, info as any));
      await runWithContext(ctx, () =>
        req.url.startsWith("/s") ? makeBinary(parent, service, info).download() : many.get(0)
      );
      if (!res.writableEnded) {
        res.end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    /**
     * @param path - the request path
     * @returns everything the server sends on one kept-alive connection for two requests
     */
    const raw = (path: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1");
        let data = "";
        socket.on("data", chunk => (data += chunk));
        socket.on("error", reject);
        socket.on("close", () => resolve(data));
        socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
        socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
      });
    try {
      for (const kind of ["s", "m"]) {
        for (let i = 0; i < sizes.length; i++) {
          const res = await fetch(`http://127.0.0.1:${port}/${kind}${i}`);
          assert.strictEqual(res.headers.get("content-length"), null);
          assert.strictEqual(await res.text(), content, `size ${sizes[i]}`);
          // Two requests, two responses with the protective headers: nothing of the content is read as a response
          const wire = await raw(`/${kind}${i}`);
          assert.strictEqual(wire.split("X-Content-Type-Options: nosniff").length - 1, 2, wire);
          assert.strictEqual(wire.split("Transfer-Encoding: chunked").length - 1, 2, wire);
          assert.ok(!/^Content-Length:/im.test(wire.split("\r\n\r\n")[0]), wire);
        }
      }
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }

  /**
   * Header values built from what the uploader announced
   */
  @test
  async downloadHeadersFromUploaderValues() {
    // File name: quoted ASCII fallback and RFC 5987 form, nothing that ends the quoted string or the header
    assert.strictEqual(attachmentDisposition(undefined), "attachment");
    assert.strictEqual(attachmentDisposition(""), "attachment");
    assert.strictEqual(attachmentDisposition("\r\n\0"), "attachment");
    for (const name of [42, ["a.txt"], { name: "a" }, null]) {
      assert.strictEqual(attachmentDisposition(name), "attachment");
    }
    assert.strictEqual(
      attachmentDisposition("plain.txt"),
      `attachment; filename="plain.txt"; filename*=UTF-8''plain.txt`
    );
    assert.strictEqual(
      attachmentDisposition(`l'été "1"; x=\\(*).png`),
      `attachment; filename="l'_t_ _1_; x=_(*).png"; ` +
        `filename*=UTF-8''l%27%C3%A9t%C3%A9%20%221%22%3B%20x%3D%5C%28%2A%29.png`
    );
    assert.strictEqual(
      attachmentDisposition("../../etc/pass%wd"),
      `attachment; filename=".._.._etc_pass_wd"; filename*=UTF-8''..%2F..%2Fetc%2Fpass%25wd`
    );
    // A lone surrogate cannot be percent-encoded: replaced
    assert.strictEqual(
      attachmentDisposition("a\ud800b\udc00c😀"),
      `attachment; filename="a_b_c__"; filename*=UTF-8''a%EF%BF%BDb%EF%BF%BDc%F0%9F%98%80`
    );
    // Bounded
    const long = attachmentDisposition("é".repeat(5000));
    assert.ok(long.length < 3000, `${long.length}`);
    assert.ok(attachmentDisposition("😀".repeat(200)).endsWith("%F0%9F%98%80"));

    // Content type: a media type, anything else is served as bytes
    const type = (mimetype: any) => binaryDownloadHeaders({ mimetype })["Content-Type"];
    for (const valid of [
      "text/html",
      "text/plain; charset=utf-8",
      "image/svg+xml",
      "application/vnd.api+json; charset=UTF-8",
      'multipart/x; boundary="a b"; x=y'
    ]) {
      assert.strictEqual(type(valid), valid);
    }
    for (const invalid of [
      undefined,
      null,
      "",
      "text",
      "text/",
      "/html",
      "text/html\r\nSet-Cookie: x=1",
      "text/html\n",
      "text/html, text/plain",
      "é/è",
      `a/${"b".repeat(300)}`,
      42,
      ["text/html"],
      { a: 1 }
    ]) {
      assert.strictEqual(type(invalid), "application/octet-stream", JSON.stringify(invalid));
    }
    // A parameter that cannot be parsed is dropped, with every character that is not printable ASCII
    for (const space of "\n\v\f\r\u00a0\u1680\u2000\u200a\u2028\u2029\u202f\u205f\u3000\ufeff") {
      for (const mimetype of [`text/plain;${space}a=b`, `text/plain; a="b${space}"`, `text/plain; a=b${space}c`]) {
        assert.strictEqual(type(mimetype), "text/plain", JSON.stringify(mimetype));
      }
      assert.strictEqual(type(`text/plain${space};a=b`), "application/octet-stream", JSON.stringify(space));
    }
    // What browsers send is parsed leniently, and written strictly
    for (const [sent, served] of [
      ["video/webm;codecs=vp8,opus", 'video/webm; codecs="vp8,opus"'],
      ["video/x-matroska;codecs=avc1,opus", 'video/x-matroska; codecs="avc1,opus"'],
      ['audio/webm;codecs="opus"', "audio/webm; codecs=opus"],
      ["text/plain;", "text/plain"],
      ["text/plain; charset=utf-8;", "text/plain; charset=utf-8"],
      [" Text/HTML \t;\tCharset = UTF-8 ;; ", "text/html; charset=UTF-8"],
      ['a/b; t="x;y\\"z\\\\"; u=1', 'a/b; t="x;y\\"z\\\\"; u=1'],
      ['a/b; t=""; u=', 'a/b; t=""'],
      ["a/b; x; =1; é=1; y=2; Y=3", "a/b; y=2"],
      ['a/b; t="open; u=1', "a/b; u=1"],
      [`a/b; long=${"c".repeat(260)}; y=2`, "a/b; y=2"]
    ]) {
      assert.strictEqual(type(sent), served, sent);
      assert.strictEqual(safeMediaType(served), served, "stable");
    }
    assert.strictEqual(type(`a/b;${'"'.repeat(1_000_000)}`), "application/octet-stream");
    assert.strictEqual(type(`a/b;${'"'.repeat(4000)}`), "a/b");
    assert.strictEqual(type(`${"a".repeat(200)}/${"b".repeat(200)}`), "application/octet-stream");
    // What is sent is what Node accepts as a header value
    const response = new http.ServerResponse(new http.IncomingMessage(null as any));
    for (let code = 0; code < 0x3100; code++) {
      const char = String.fromCharCode(code);
      for (const [name, value] of Object.entries(
        binaryDownloadHeaders({ mimetype: `text/plain;${char}a=b${char}`, name: `a${char}b` })
      )) {
        response.setHeader(name, value);
        assert.ok(/^[\x20-\x7e]*$/.test(`${value}`), `${code} in ${name}`);
      }
    }
    // The stored size never frames the response
    assert.ok(!("Content-Length" in binaryDownloadHeaders({ size: 12 } as any)));
    // Characters that reorder the displayed name are dropped
    assert.strictEqual(
      attachmentDisposition("\u202egnp.exe\u200e\u2066"),
      `attachment; filename="gnp.exe"; filename*=UTF-8''gnp.exe`
    );
    assert.deepStrictEqual(binaryDownloadHeaders({}), {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": "attachment",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox"
    });
  }

  /**
   * The index of a REST route is a string: it is parsed by every item action.
   */
  @test
  async binariesActionsParseStringIndex() {
    const parentInstance = makeFakeParent();
    const service = makeServiceStub({ getRedirectUrlFromObject: sinon.stub().resolves("https://cdn.example/p") });
    const b = makeBinaries({ instance: parentInstance, attribute: "photos" }, service);
    b.push(new BinariesItem(b, { hash: "p1", size: 1, name: "p1", mimetype: "text/plain" } as any));
    b.push(new BinariesItem(b, { hash: "p2", size: 2, name: "p2", mimetype: "text/plain" } as any));

    await runWithCtx({}, async () => {
      const url = await b.getUrl("1" as any);
      assert.strictEqual(url.Location, "https://cdn.example/p");
      assert.strictEqual(url.Map.hash, "p2");
      await assert.rejects(() => b.getUrl("2" as any), WebdaError.NotFound);
      await b.setMetadata("1" as any, "p2", { caption: "second" } as any);
    });
    assert.deepStrictEqual(b[1].metadata, { caption: "second" });
    await b.deleteAt("1" as any, "p2");
    assert.deepStrictEqual(service.delete.firstCall.args.slice(1), ["photos", 1]);
    assert.deepStrictEqual(
      Array.from(b, item => item.hash),
      ["p1"]
    );
  }

  /**
   * The service can already have removed the item from the collection: it is not removed twice.
   */
  @test
  async binariesDeleteWhenServiceUpdatesTheCollection() {
    const service = makeServiceStub();
    const b = makeBinaries({ instance: makeFakeParent(), attribute: "photos" }, service);
    for (const hash of ["p1", "p2", "p3", "p4"]) {
      b.push(new BinariesItem(b, { hash, size: 1, name: hash, mimetype: "text/plain" } as any));
    }
    service.delete = sinon.stub().callsFake(async (_instance: any, _attribute: string, index: number) => {
      b.splice(index, 1);
    });
    await b.deleteAt(0, "p1");
    assert.deepStrictEqual(
      Array.from(b, item => item.hash),
      ["p2", "p3", "p4"]
    );
    await b.delete(b[1]);
    assert.deepStrictEqual(
      Array.from(b, item => item.hash),
      ["p2", "p4"]
    );
    // Last item: nothing left at its index
    await b.deleteAt(1, "p4");
    assert.deepStrictEqual(
      Array.from(b, item => item.hash),
      ["p2"]
    );
  }

  /**
   * `assign` on a model without any file yet gives an empty collection.
   */
  @test
  binariesAssignWithoutFiles() {
    const service: any = { tag: "stub-service" };
    const stub = sinon.stub(useCore(), "getBinaryStore" as any).returns(service);
    try {
      const model: any = {};
      const b = new BinariesImpl().assign(model, "photos");
      assert.strictEqual(b.length, 0);
      assert.strictEqual((b as any)[WEBDA_STORAGE]["__parent__"].instance, model);
    } finally {
      stub.restore();
    }
  }
}

/**
 * BinaryService base-class tests — exercise the concrete logic on the
 * abstract class via a minimal subclass that no-ops the abstract methods.
 */
class TestableBinaryService extends BinaryService {
  storeStub = sinon.stub().resolves();
  deleteStub = sinon.stub().resolves();

  async store(): Promise<void> {
    return this.storeStub();
  }
  async getUsageCount(): Promise<number> {
    return 0;
  }
  async delete(): Promise<void> {
    return this.deleteStub();
  }
  async _get(_info: BinaryMap): Promise<Readable> {
    return Readable.from(Buffer.from("payload"));
  }
  async cascadeDelete(): Promise<void> {}
}

@suite
class BinaryServiceUnitTest extends WebdaApplicationTest {
  /**
   * Build a service instance with sane parameters and a fake metrics shim
   * (avoids having to register the service with Core).
   */
  private makeService(modelMap: any = { "*": ["*"] }): TestableBinaryService {
    const params = new BinaryParameters().load({ models: modelMap });
    const svc = new TestableBinaryService("binaryStub", params);
    // initMetrics() needs Core registration; stub the metrics object.
    (svc as any).metrics = {
      upload: { inc: sinon.stub() },
      download: { inc: sinon.stub() },
      delete: { inc: sinon.stub() },
      metadataUpdate: { inc: sinon.stub() }
    };
    return svc;
  }

  /**
   * `streamToBuffer` static utility roundtrip.
   */
  @test
  async streamToBuffer() {
    const stream = Readable.from(Buffer.from("hello world"));
    const buf = await BinaryService.streamToBuffer(stream);
    assert.strictEqual(buf.toString(), "hello world");
  }

  /**
   * `BinaryParameters.maxFileSize` accepts both a number and a string.
   */
  @test
  parametersMaxFileSize() {
    const p = new BinaryParameters().load({ maxFileSize: 1024 });
    assert.strictEqual(p.maxFileSize, 1024);
    p.maxFileSize = "2 MB";
    assert.strictEqual(p.maxFileSize, 2 * 1024 * 1024);
    // Default (no value passed) is 10 MB.
    const def = new BinaryParameters().load({});
    assert.strictEqual(def.maxFileSize, 10 * 1024 * 1024);
    assert.deepStrictEqual(def.models, { "*": ["*"] });
  }

  /**
   * `handleBinary(model, attribute)` maps to score: -1, 0, 1, 2.
   */
  @test
  handleBinaryScores() {
    // Explicit model+attribute → 2
    let svc = this.makeService({ User: ["avatar"] });
    assert.strictEqual(svc.handleBinary("User", "avatar"), 2);
    assert.strictEqual(svc.handleBinary("User", "other"), -1);

    // Explicit model with wildcard attribute → 1
    svc = this.makeService({ User: ["*"] });
    assert.strictEqual(svc.handleBinary("User", "avatar"), 1);

    // Default-with-attribute → 1
    svc = this.makeService({ "*": ["avatar"] });
    assert.strictEqual(svc.handleBinary("User", "avatar"), 1);
    assert.strictEqual(svc.handleBinary("User", "x"), -1);

    // Default-with-wildcard → 0
    svc = this.makeService({ "*": ["*"] });
    assert.strictEqual(svc.handleBinary("Anything", "x"), 0);

    // No default at all → -1
    svc = this.makeService({ User: ["avatar"] });
    assert.strictEqual(svc.handleBinary("Other", "y"), -1);
  }

  /**
   * `getRedirectUrlFromObject` default returns null.
   */
  @test
  async getRedirectUrlFromObjectDefaultsToNull() {
    const svc = this.makeService();
    const ctx = new OperationContext();
    await ctx.init();
    const url = await svc.getRedirectUrlFromObject({} as any, ctx);
    assert.strictEqual(url, null);
  }

  /**
   * `putRedirectUrl` default throws NotFound.
   */
  @test
  async putRedirectUrlDefaultsToNotFound() {
    const svc = this.makeService();
    await assert.rejects(() => svc.putRedirectUrl({} as any, "p", {} as any, {} as any), WebdaError.NotFound);
  }

  /**
   * `get(info)` emits an event, increments the metric, and returns a stream.
   */
  @test
  async getEmitsAndStreams() {
    const svc = this.makeService();
    const emitSpy = sinon.spy(svc, "emit" as any);
    const stream = await svc.get({} as any);
    assert.ok(stream instanceof Readable);
    assert.strictEqual(emitSpy.callCount, 1);
    assert.strictEqual(emitSpy.firstCall.args[0], "Binary.Get");
  }

  /**
   * `getFile(ctx)` consumes the raw input and yields a `MemoryBinaryFile`.
   */
  @test
  async getFileReturnsMemoryFile() {
    const svc = this.makeService();
    const ctx = new OperationContext();
    await ctx.init();
    ctx.setParameters({ size: 5, mimetype: "text/plain", name: "f.txt" } as any);
    (ctx as any).getRawInput = async () => Buffer.from("hello");
    const file = await svc.getFile(ctx);
    assert.ok(file instanceof MemoryBinaryFile);
    assert.strictEqual(file.name, "f.txt");
    assert.strictEqual(file.mimetype, "text/plain");
    assert.strictEqual(file.size, 5);
    // The size is the one of the bytes received, whatever was declared
    ctx.setParameters({ size: 3, mimetype: "text/plain", name: "f.txt" } as any);
    assert.strictEqual((await svc.getFile(ctx)).size, 5);
    // A content type that is not a media type is refused
    for (const mimetype of ["text/plain\u000b;a=b", "text/html\r\nX: 1", "nope", ["text/plain"]]) {
      ctx.setParameters({ mimetype } as any);
      await assert.rejects(() => svc.getFile(ctx), WebdaError.BadRequest, JSON.stringify(mimetype));
    }
    assert.ok(file.hash, "hash must be populated");
    assert.ok(file.challenge, "challenge must be populated");
  }

  /**
   * `getFile` defaults mimetype/name when absent.
   */
  @test
  async getFileDefaultsMissingFields() {
    const svc = this.makeService();
    const ctx = new OperationContext();
    await ctx.init();
    ctx.setParameters({} as any);
    (ctx as any).getRawInput = async () => Buffer.from("ab");
    const file = await svc.getFile(ctx);
    assert.strictEqual(file.mimetype, "application/octet-stream");
    assert.strictEqual(file.name, "data.bin");
  }

  /**
   * `getFile` takes the mimetype of a raw body from its Content-Type, never from a multipart envelope
   */
  @test
  async getFileMimetypeFromContentType() {
    const svc = this.makeService();
    const upload = async (headers: Record<string, string>, parameters: any = {}) => {
      const ctx = new WebContext(
        new HttpContext("test.webda.io", "POST", "/", "http", 80, headers).setBody(Buffer.from("png"))
      );
      ctx.setParameters(parameters);
      return svc.getFile(ctx);
    };
    assert.strictEqual((await upload({ "content-type": "image/png; charset=binary" })).mimetype, "image/png");
    assert.strictEqual(
      (await upload({ "content-type": "image/png" }, { mimetype: "image/gif" })).mimetype,
      "image/gif"
    );
    assert.strictEqual(
      (await upload({ "content-type": "multipart/form-data; boundary=X" })).mimetype,
      "application/octet-stream"
    );
    assert.strictEqual((await upload({})).mimetype, "application/octet-stream");
  }

  /**
   * `getFile` computes the challenge as md5("WEBDA" || bytes), also for content that is not valid UTF-8
   */
  @test
  async getFileChallengeIsByteCorrect() {
    const svc = this.makeService();
    const ctx = new OperationContext();
    await ctx.init();
    ctx.setParameters({} as any);
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3]);
    (ctx as any).getRawInput = async () => bytes;
    const file = await svc.getFile(ctx);
    assert.strictEqual(file.hash, crypto.createHash("md5").update(bytes).digest("hex"));
    assert.strictEqual(file.challenge, crypto.createHash("md5").update("WEBDA").update(bytes).digest("hex"));
    // The same value as the hashes computed from the stream
    assert.deepStrictEqual(await new MemoryBinaryFile(bytes).computeHashes(), {
      hash: file.hash,
      challenge: file.challenge,
      size: bytes.length
    });
  }

  /**
   * Hashes to store are computed from the bytes: a wrong preset hash is rejected, a preset challenge is replaced, a
   * preset hash in upper case is accepted and normalised
   */
  @test
  async verifiedHashesComputeFromBytes() {
    const svc: any = this.makeService();
    const bytes = Buffer.from("verified");
    const hash = crypto.createHash("md5").update(bytes).digest("hex");
    const challenge = crypto.createHash("md5").update("WEBDA").update(bytes).digest("hex");
    await assert.rejects(
      () => svc.verifiedHashes(new MemoryBinaryFile(bytes, { hash: "0".repeat(32) })),
      WebdaError.BadRequest
    );
    const file = new MemoryBinaryFile(bytes, { hash: hash.toUpperCase(), challenge: "forged" });
    assert.deepStrictEqual(await svc.verifiedHashes(file), { hash, challenge, size: bytes.length });
    assert.strictEqual(file.hash, hash);
    assert.strictEqual(file.challenge, challenge);
  }

  /**
   * `getFile` rejects oversized uploads.
   */
  @test
  async getFileRejectsTooBig() {
    const svc = this.makeService();
    const ctx = new OperationContext();
    await ctx.init();
    ctx.setParameters({ size: 100 * 1024 * 1024 } as any); // 100 MB > default 10 MB
    await assert.rejects(() => svc.getFile(ctx), WebdaError.BadRequest);
  }

  /**
   * `downloadTo` writes the binary to disk and resolves.
   */
  @test
  async downloadToWritesFile() {
    const svc = this.makeService();
    const tmp = process.cwd() + "/.binary-spec-download.tmp";
    try {
      await svc.downloadTo({} as any, tmp);
      const fs = await import("fs");
      assert.ok(fs.existsSync(tmp));
      assert.strictEqual(fs.readFileSync(tmp, "utf8"), "payload");
      fs.unlinkSync(tmp);
    } catch (e) {
      const fs = await import("fs");
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      throw e;
    }
  }

  /**
   * `uploadSuccess` rejects when the file carries unknown attributes — the
   * always-truthy `if (additionalAttr = filter(...))` quirk was fixed in
   * commit 6fdf4982 so the throw now fires only when extras are present.
   */
  @test
  async uploadSuccessThrowsOnExtraAttrs() {
    const svc = this.makeService();
    const file: any = { hash: "x", size: 1, name: "n", mimetype: "t", weird: "extra" };
    const target: any = { getUUID: () => "uid", x: [] };
    await assert.rejects(() => svc.uploadSuccess(target, "x", file), /Invalid file object/);
  }

  /**
   * The size stored with a file is the one of its bytes, whatever is set on it
   */
  @test
  async storedSizeIsTheSizeOfTheContent() {
    assert.strictEqual(new MemoryBinaryFile("é", { size: 12 }).size, 2);
    const file = new MemoryBinaryFile(Buffer.from("content"));
    file.size = 3;
    await (this.makeService() as any).verifiedHashes(file);
    assert.strictEqual(file.size, 7);
  }

  /**
   * A content type that is not a media type is never stored: refused by the challenge, replaced on the last step
   * every store goes through
   */
  @test
  async contentTypeIsAMediaTypeWhenStored() {
    const service = makeServiceStub();
    const single = makeBinary({ instance: makeFakeParent(), attribute: "image" }, service);
    const many = makeBinaries({ instance: makeFakeParent(), attribute: "photos" }, service);
    await runWithCtx({}, async () => {
      for (const mimetype of ["text/plain\u000b;a=b", "text/html\r\nX: 1", "nope", 42, ["text/plain"]]) {
        for (const target of [single, many]) {
          await assert.rejects(
            () => target.attachChallenge({ hash: "0a", challenge: "0b", mimetype } as any),
            WebdaError.BadRequest,
            JSON.stringify(mimetype)
          );
        }
      }
      await single.attachChallenge({ hash: "0a", challenge: "0b", mimetype: "image/svg+xml; charset=utf-8" } as any);
      // None announced, or the empty type of a browser that does not know it
      for (const mimetype of [undefined, null, ""]) {
        await many.attachChallenge({ hash: "0a", challenge: "0b", mimetype } as any);
      }
    });
    assert.strictEqual(service.putRedirectUrl.callCount, 4);
    // The store receives the normalised type
    await runWithCtx({}, async () => {
      for (const target of [single, many]) {
        await target.attachChallenge({ hash: "0a", challenge: "0b", mimetype: "video/webm;codecs=vp8,opus" } as any);
        assert.strictEqual(service.putRedirectUrl.lastCall.args[2].mimetype, 'video/webm; codecs="vp8,opus"');
      }
    });
    const svc = this.makeService();
    for (const [sent, stored] of [
      ["text/plain;\u000ba=b", "text/plain"],
      ["text/html\r\nX: 1", "application/octet-stream"],
      ["", "application/octet-stream"],
      ["image/png", "image/png"],
      [undefined, undefined]
    ]) {
      const target: any = { patch: sinon.stub().resolves() };
      await svc.uploadSuccess(target, "x", { hash: "0a", size: 1, name: "n", mimetype: sent } as any);
      assert.strictEqual(target.patch.firstCall.args[0].x.mimetype, stored);
    }
  }

  /**
   * `uploadSuccess` accepts an object with `toBinaryFileInfo()` — the
   * `toBinaryFileInfo()` branch runs and then proceeds to persistence via
   * `object.patch`. The fake target stubs `patch` so we can confirm both
   * the conversion path and the persistence call site fire.
   */
  @test
  async uploadSuccessRunsToBinaryFileInfoBranch() {
    const svc = this.makeService();
    const file = new MemoryBinaryFile(Buffer.from("y"), { hash: "h", size: 1, name: "y", mimetype: "text/plain" });
    const patches: any[] = [];
    const target: any = {
      getUUID: () => "u",
      y: undefined,
      patch: async (data: any) => {
        patches.push(data);
      }
    };
    await svc.uploadSuccess(target, "y", file as any);
    assert.strictEqual(patches.length, 1);
    assert.strictEqual(patches[0].y.hash, "h");
    assert.strictEqual(patches[0].y.name, "y");
  }

  /**
   * `uploadSuccess` rejects only when the file payload carries
   * unrecognized properties. The previous always-truthy
   * `if (additionalAttr = filter(...))` guard fired on every call;
   * the post-fix shape compares `filter(...).length > 0`. The error
   * message names the offending attributes so the client can fix them.
   */
  @test
  async uploadSuccessRejectsExtraAttributes() {
    const svc = this.makeService();
    const file: any = { hash: "x", size: 1, name: "n", mimetype: "t", garbage: "extra" };
    const target: any = { getUUID: () => "uid", x: undefined, patch: async () => {} };
    await assert.rejects(
      () => svc.uploadSuccess(target, "x", file),
      (err: Error) => /Invalid file object.*garbage/.test(err.message)
    );
  }

  /**
   * A collection attribute holds at most the `@maxItems` its model declares, `maxBinaries` of the service otherwise:
   * a new binary is refused before anything is stored or signed, and again when it is linked.
   */
  @test
  async collectionHoldsALimitedNumberOfBinaries() {
    const svc = this.makeService();
    assert.strictEqual(svc.getParameters().maxBinaries, 100);
    assert.strictEqual(new BinaryParameters().load({ maxBinaries: 7 }).maxBinaries, 7);
    const info = (hash: string): any => ({ hash, size: 1, name: hash, mimetype: "t" });
    const patches: any[] = [];
    /**
     * @param maxItems - `@maxItems` of the attribute, if declared
     * @param items - stored items
     * @returns a model instance holding a collection
     */
    const holder = (maxItems: number | undefined, items: any[]): any => ({
      constructor: {
        Metadata: {
          Relations: { behaviors: [{ attribute: "items", behavior: "Webda/BinariesImpl" }] },
          Schemas: { Stored: { properties: { items: { type: "array", maxItems } } } }
        }
      },
      getUUID: () => "u",
      items,
      patch: async (data: any) => {
        patches.push(data);
      }
    });
    assert.strictEqual(svc.getMaxBinaries(holder(2, []), "items"), 2);
    assert.strictEqual(svc.getMaxBinaries(holder(undefined, []), "items"), 100);
    assert.strictEqual(svc.getMaxBinaries({ getUUID: () => "u" } as any, "items"), 100);
    svc.checkBinariesCount(holder(2, []), "items", 1);
    assert.throws(
      () => svc.checkBinariesCount(holder(2, []), "items", 2),
      (err: any) => err instanceof WebdaError.BadRequest && /'items' holds at most 2/.test(err.message)
    );

    // Linking: the stored value is what counts
    const full = holder(2, [info("a"), info("b")]);
    await assert.rejects(() => svc.uploadSuccess(full, "items", info("c")), WebdaError.BadRequest);
    assert.deepStrictEqual(patches, []);
    await svc.uploadSuccess(full, "items", info("a"));
    assert.strictEqual(patches.pop().items.length, 2);
    svc.getParameters().maxBinaries = 3;
    const byService = holder(undefined, [info("a"), info("b")]);
    await svc.uploadSuccess(byService, "items", info("c"));
    assert.strictEqual(patches.pop().items.length, 3);
    byService.items = [info("a"), info("b"), info("c")];
    await assert.rejects(() => svc.uploadSuccess(byService, "items", info("d")), WebdaError.BadRequest);

    // The actions refuse before the content is stored, an upload address signed or an upload completed
    const stubs = {
      getFile: sinon.stub(svc, "getFile").resolves(
        Object.assign(new MemoryBinaryFile(Buffer.from("hello"), { name: "h.txt", mimetype: "text/plain", size: 5 }), {
          hash: "abc",
          challenge: "wb-abc"
        }) as any
      ),
      putRedirectUrl: sinon.stub(svc, "putRedirectUrl").resolves({ url: "https://signed.example/up" } as any),
      completeUpload: sinon.stub(svc, "completeUpload").resolves()
    };
    const collection = makeBinaries({ instance: full, attribute: "items" }, svc);
    collection.push(info("a"), info("b"));
    await runWithCtx({}, async () => {
      await assert.rejects(() => collection.attach(), WebdaError.BadRequest);
      await assert.rejects(
        () => collection.attachChallenge({ hash: "0c", challenge: "0d" } as any),
        WebdaError.BadRequest
      );
      await assert.rejects(() => collection.complete("0c"), WebdaError.BadRequest);
      // A binary the collection already holds is still acknowledged
      assert.strictEqual(await collection.attachChallenge({ hash: "a", challenge: "0d" } as any), undefined);
      await collection.complete("a");
    });
    assert.strictEqual(svc.storeStub.callCount, 0);
    assert.strictEqual(stubs.putRedirectUrl.callCount, 0);
    assert.strictEqual(stubs.completeUpload.callCount, 0);
    assert.strictEqual(collection.length, 2);
    // Below the limit the actions go through
    const room = makeBinaries({ instance: holder(4, []), attribute: "items" }, svc);
    room.push(info("a"), info("b"));
    await runWithCtx({}, async () => {
      await room.attach();
      await room.complete("0c");
    });
    assert.strictEqual(svc.storeStub.callCount, 1);
    assert.strictEqual(stubs.completeUpload.callCount, 1);
  }

  /**
   * `uploadSuccess` for a `Webda/BinariesImpl` collection appends the
   * incoming `BinaryFileInfo` to the existing collection (deduped by
   * hash) and patches the parent with the new array.
   */
  @test
  async uploadSuccessAppendsToCollection() {
    const svc = this.makeService();
    const file: any = { hash: "new", size: 1, name: "new", mimetype: "t" };
    const patches: any[] = [];
    const target: any = {
      constructor: {
        Metadata: {
          Relations: {
            behaviors: [{ attribute: "items", behavior: "Webda/BinariesImpl" }]
          }
        }
      },
      getUUID: () => "u",
      items: [{ hash: "existing", size: 1, name: "old", mimetype: "t" }],
      patch: async (data: any) => {
        patches.push(data);
      }
    };
    await svc.uploadSuccess(target, "items", file);
    assert.strictEqual(patches.length, 1);
    assert.strictEqual(patches[0].items.length, 2);
    assert.strictEqual(patches[0].items[0].hash, "existing");
    assert.strictEqual(patches[0].items[1].hash, "new");
  }

  /**
   * Same hash arriving twice is a no-op append for collections — the
   * existing entry stays in place and the array length doesn't grow.
   */
  @test
  async uploadSuccessSkipsDuplicateHashInCollection() {
    const svc = this.makeService();
    const file: any = { hash: "dup", size: 1, name: "x", mimetype: "t" };
    const patches: any[] = [];
    const target: any = {
      constructor: {
        Metadata: {
          Relations: {
            behaviors: [{ attribute: "items", behavior: "Webda/BinariesImpl" }]
          }
        }
      },
      getUUID: () => "u",
      items: [{ hash: "dup", size: 1, name: "x", mimetype: "t" }],
      patch: async (data: any) => {
        patches.push(data);
      }
    };
    await svc.uploadSuccess(target, "items", file);
    assert.strictEqual(patches.length, 1);
    assert.strictEqual(patches[0].items.length, 1);
  }

  /**
   * A collection without a stored value yet starts empty
   */
  @test
  async uploadSuccessStartsAnEmptyCollection() {
    const svc = this.makeService();
    const patches: any[] = [];
    const target: any = {
      constructor: {
        Metadata: { Relations: { behaviors: [{ attribute: "items", behavior: "Webda/BinariesImpl" }] } }
      },
      getUUID: () => "u",
      patch: async (data: any) => {
        patches.push(data);
      }
    };
    await svc.uploadSuccess(target, "items", { hash: "first", size: 1, name: "f", mimetype: "t" } as any);
    assert.deepStrictEqual(
      patches[0].items.map(i => i.hash),
      ["first"]
    );
  }

  /**
   * A read error while hashing the content rejects the computation
   */
  @test
  async computeHashesPropagatesStreamErrors() {
    const file = new MemoryBinaryFile(Buffer.from("x"), { name: "x" });
    file.get = async () =>
      new Readable({
        read() {
          this.destroy(new Error("read failed"));
        }
      });
    await assert.rejects(() => file.computeHashes(), /read failed/);
  }

  /**
   * Hash normalisation lower-cases strings and leaves anything else unchanged
   */
  @test
  normalizeHashesKeepsNonStrings() {
    assert.strictEqual(normalizeHash("ABC"), "abc");
    assert.strictEqual(normalizeHash(undefined), undefined);
    assert.strictEqual(normalizeHash(12 as any), 12);
    assert.strictEqual(normalizeHashes(undefined), undefined);
    assert.strictEqual(normalizeHashes("ABC" as any), "ABC");
    assert.deepStrictEqual(normalizeHashes({ hash: "AB", challenge: "CD", name: "N" } as any), {
      hash: "ab",
      challenge: "cd",
      name: "N"
    });
  }

  /**
   * The dedup runs on the stored copy: a stale instance does not append a hash another request already linked.
   */
  @test
  async uploadSuccessDedupsOnStoredValue() {
    const svc = this.makeService();
    const emit = sinon.stub(svc, "emit").resolves();
    const info: any = { hash: "h1", size: 3, mimetype: "text/plain", name: "a", challenge: "c" };
    const other = { hash: "h0", size: 1, mimetype: "text/plain", name: "o" };
    const patches: any[] = [];
    const stale: any = {
      constructor: { Metadata: { Relations: { behaviors: [{ attribute: "files", behavior: "Webda/BinariesImpl" }] } } },
      files: [],
      ref: () => ({ get: async () => ({ files: [other, { ...info, challenge: undefined }] }) }),
      patch: async (data: any) => {
        patches.push(data);
      }
    };
    await svc.uploadSuccess(stale, "files", { ...info });
    assert.strictEqual(patches[0].files.length, 2, "the stored items are kept, the hash is not appended");
    assert.strictEqual(emit.getCalls().filter(c => c.args[0] === "Binary.UploadSuccess").length, 0);
    // Not stored yet: the in-memory value is used
    const fresh: any = {
      ...stale,
      ref: () => ({ get: async () => undefined }),
      files: [other]
    };
    patches.length = 0;
    await svc.uploadSuccess(fresh, "files", { ...info });
    assert.strictEqual(patches[0].files.length, 2);
    assert.strictEqual(emit.getCalls().filter(c => c.args[0] === "Binary.UploadSuccess").length, 1);
  }

  /**
   * `isLinked` covers collections and single binaries.
   */
  @test
  async isLinkedHelper() {
    const svc: any = this.makeService();
    const collection: any = {
      constructor: { Metadata: { Relations: { behaviors: [{ attribute: "files", behavior: "Webda/BinariesImpl" }] } } },
      files: [{ hash: "a" }]
    };
    assert.strictEqual(svc.isLinked(collection, "files", "a"), true);
    assert.strictEqual(svc.isLinked(collection, "files", "b"), false);
    const single: any = { one: { hash: "a" } };
    assert.strictEqual(svc.isLinked(single, "one", "a"), true);
    assert.strictEqual(svc.isLinked(single, "one", "b"), false);
    assert.strictEqual(svc.isLinked({}, "one", "a"), false);
  }

  /**
   * Services without pending uploads answer 404 on completion.
   */
  @test
  async completeUploadDefaultsToNotFound() {
    const svc = this.makeService();
    await assert.rejects(
      () => svc.completeUpload({} as any, "files", "h"),
      (e: any) => e instanceof WebdaError.NotFound
    );
  }

  /**
   * `uploadSuccess` emits `Binary.UploadSuccess` once per newly linked item, never exposes the challenge,
   * and stays silent when the item is already linked.
   */
  @test
  async uploadSuccessEmitsOnce() {
    const svc = this.makeService();
    const emit = sinon.stub(svc, "emit").resolves();
    const info: any = { hash: "h1", size: 3, mimetype: "text/plain", name: "a", challenge: "c" };
    const target: any = {
      constructor: { Metadata: { Relations: { behaviors: [{ attribute: "files", behavior: "Webda/BinariesImpl" }] } } },
      files: [],
      patch: async (data: any) => {
        target.files = data.files;
      }
    };
    await svc.uploadSuccess(target, "files", { ...info });
    await svc.uploadSuccess(target, "files", { ...info });
    const calls = emit.getCalls().filter(c => c.args[0] === "Binary.UploadSuccess");
    assert.strictEqual(calls.length, 1);
    const payload: any = calls[0].args[1];
    assert.strictEqual(payload.object.hash, "h1");
    assert.strictEqual(payload.object.challenge, undefined);
    assert.strictEqual(payload.service, svc);
    assert.strictEqual(payload.target, target);

    // Single Binary: same hash twice emits once, a new hash emits again
    const single: any = {
      constructor: { Metadata: { Relations: { behaviors: [{ attribute: "one", behavior: "Webda/Binary" }] } } },
      one: undefined,
      patch: async (data: any) => {
        single.one = data.one;
      }
    };
    emit.resetHistory();
    await svc.uploadSuccess(single, "one", { ...info });
    await svc.uploadSuccess(single, "one", { ...info });
    await svc.uploadSuccess(single, "one", { ...info, hash: "h2" });
    assert.strictEqual(emit.getCalls().filter(c => c.args[0] === "Binary.UploadSuccess").length, 2);
  }

  /**
   * A model holding a `BinariesImpl` subclass is hydrated with the behavior even when the attribute is unset
   * (undefined) or a raw empty array, so uploads append and deletes splice. This is how the runtime guarantees
   * the classification: `__hydrateBehaviors` runs on every load/patch path.
   */
  @test
  async subclassCollectionAppends() {
    const svc = this.makeService();
    for (const raw of [undefined, [], null]) {
      const holder = new PhotoHolder({ photos: raw });
      assert.ok(holder.photos instanceof PhotoLike);
      const target: any = holder;
      await svc.uploadSuccess(target, "photos", { hash: "a", size: 1, mimetype: "t", name: "a" });
      await svc.uploadSuccess(target, "photos", { hash: "b", size: 1, mimetype: "t", name: "b" });
      assert.deepStrictEqual(
        Array.from(holder.photos as any[], (i: any) => i.hash),
        ["a", "b"]
      );
      assert.ok(holder.photos instanceof PhotoLike);
      await svc.deleteSuccess(target, "photos", 0);
      assert.deepStrictEqual(
        Array.from(holder.photos as any[], (i: any) => i.hash),
        ["b"]
      );
    }
  }

  /**
   * `deleteSuccess` for a `Webda/BinariesImpl` collection drops the item
   * at `index` from a fresh copy of `object[property]` and patches the
   * parent. Mirrors the upload path's persistence shape.
   */
  @test
  async deleteSuccessSplicesCollectionItem() {
    const svc = this.makeService();
    const patches: any[] = [];
    const target: any = {
      constructor: {
        Metadata: {
          Relations: {
            behaviors: [{ attribute: "items", behavior: "Webda/BinariesImpl" }]
          }
        }
      },
      getUUID: () => "u",
      items: [
        { hash: "h0", size: 1, name: "a", mimetype: "t" },
        { hash: "h1", size: 1, name: "b", mimetype: "t" },
        { hash: "h2", size: 1, name: "c", mimetype: "t" }
      ],
      patch: async (data: any) => {
        patches.push(data);
      }
    };
    await svc.deleteSuccess(target, "items", 1);
    assert.strictEqual(patches.length, 1);
    assert.strictEqual(patches[0].items.length, 2);
    assert.strictEqual(patches[0].items[0].hash, "h0");
    assert.strictEqual(patches[0].items[1].hash, "h2");
  }

  /**
   * `deleteSuccess` on a collection without a valid index keeps the items,
   * a collection that was never set is patched as an empty one.
   */
  @test
  async deleteSuccessWithoutItemToRemove() {
    const svc = this.makeService();
    const patches: any[] = [];
    const target: any = {
      constructor: { Metadata: { Relations: { behaviors: [{ attribute: "items", behavior: "Webda/BinariesImpl" }] } } },
      getUUID: () => "u",
      items: [{ hash: "h0", size: 1, name: "a", mimetype: "t" }],
      patch: async (data: any) => {
        patches.push(data);
      }
    };
    await svc.deleteSuccess(target, "items");
    await svc.deleteSuccess(target, "items", 3);
    assert.deepStrictEqual(
      patches.map(p => p.items.map((i: any) => i.hash)),
      [["h0"], ["h0"]]
    );
    target.items = undefined;
    await svc.deleteSuccess(target, "items");
    assert.deepStrictEqual(patches[2], { items: [] });
  }

  /**
   * `deleteSuccess` for a single `Webda/Binary` clears the attribute by
   * patching `undefined`.
   */
  @test
  async deleteSuccessClearsSingleBinary() {
    const svc = this.makeService();
    const patches: any[] = [];
    const target: any = {
      constructor: {
        Metadata: {
          Relations: {
            behaviors: [{ attribute: "avatar", behavior: "Webda/Binary" }]
          }
        }
      },
      getUUID: () => "u",
      avatar: { hash: "h", size: 1, name: "a", mimetype: "t" },
      patch: async (data: any) => {
        patches.push(data);
      }
    };
    await svc.deleteSuccess(target, "avatar");
    assert.strictEqual(patches.length, 1);
    assert.strictEqual(patches[0].avatar, undefined);
  }

  /**
   * `BinaryFile.getHashes` computes md5 + WEBDA-prefixed challenge once.
   */
  @test
  async binaryFileGetHashes() {
    const file = new MemoryBinaryFile(Buffer.from("hello"));
    const { hash, challenge } = await file.getHashes();
    assert.strictEqual(hash, "5d41402abc4b2a76b9719d911017c592");
    assert.ok(challenge);
    // Cached: second call must return same values.
    const again = await file.getHashes();
    assert.deepStrictEqual(again, { hash, challenge });
  }

  /**
   * `BinaryFile.toBinaryFileInfo` returns the plain object.
   */
  @test
  binaryFileToBinaryFileInfo() {
    const file = new MemoryBinaryFile(Buffer.from("y"), { name: "y.bin", mimetype: "text/plain", size: 1 });
    file.hash = "h";
    file.challenge = "c";
    const info = file.toBinaryFileInfo();
    assert.deepStrictEqual(info, {
      hash: "h",
      size: 1,
      mimetype: "text/plain",
      metadata: {},
      challenge: "c",
      name: "y.bin"
    });
  }

  /**
   * `LocalBinaryFile.get()` opens a read stream from disk.
   */
  @test
  async localBinaryFileGet() {
    const fs = await import("fs");
    const tmp = process.cwd() + "/.binary-spec-local.tmp";
    fs.writeFileSync(tmp, "hi-there");
    try {
      const file = new LocalBinaryFile(tmp);
      assert.strictEqual(file.size, 8);
      assert.ok(file.mimetype);
      const buf = await BinaryService.streamToBuffer(await file.get());
      assert.strictEqual(buf.toString(), "hi-there");
    } finally {
      fs.unlinkSync(tmp);
    }
  }

  /**
   * `MemoryBinaryFile` accepts a string buffer too.
   */
  @test
  async memoryBinaryFileFromString() {
    const file = new MemoryBinaryFile("hi", { name: "h" });
    assert.strictEqual(file.size, 2);
    const buf = await BinaryService.streamToBuffer(await file.get());
    assert.strictEqual(buf.toString(), "hi");
  }

  /**
   * `BinaryMap.getAsBuffer()` proxies through service.get.
   */
  @test
  async binaryMapGetAsBuffer() {
    const svc = this.makeService();
    const map = new BinaryMap(svc, { hash: "x", size: 7, name: "p", mimetype: "text/plain" });
    const buf = await map.getAsBuffer();
    assert.strictEqual(buf.toString(), "payload");
  }

  /**
   * `BinaryMap.downloadTo()` proxies to service.downloadTo.
   */
  @test
  async binaryMapDownloadTo() {
    const svc = this.makeService();
    const map = new BinaryMap(svc, { hash: "x", size: 1, name: "p", mimetype: "text/plain" });
    const fs = await import("fs");
    const tmp = process.cwd() + "/.binary-spec-mapdt.tmp";
    try {
      await map.downloadTo(tmp);
      assert.ok(fs.existsSync(tmp));
      fs.unlinkSync(tmp);
    } catch (e) {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      throw e;
    }
  }

  /**
   * `checkMap(model, property)` consults `useModelMetadata` for the
   * Identifier and delegates to `handleBinary`. Returns silently on a
   * known mapping; throws on an unknown one.
   */
  @test
  checkMapKnownMapping() {
    const svc = this.makeService({ "*": ["*"] });
    const fakeModel: any = { Metadata: { Identifier: "Anything" } };
    // Should not throw — wildcard model+attribute matches.
    assert.doesNotThrow(() => (svc as any).checkMap(fakeModel, "x"));
  }

  @test
  checkMapUnknownMapping() {
    const svc = this.makeService({ User: ["avatar"] });
    const fakeModel: any = { Metadata: { Identifier: "Other" } };
    assert.throws(() => (svc as any).checkMap(fakeModel, "x"), /Unknown mapping/);
  }

  /**
   * `verifyMapAndStore` throws NotFound when no mapping exists.
   */
  @test
  verifyMapAndStoreThrowsForUnknownMapping() {
    const svc = this.makeService({ User: ["avatar"] });
    const ctx: any = { parameter: (n: string) => (n === "model" ? "Other" : "x") };
    assert.throws(() => (svc as any).verifyMapAndStore(ctx), WebdaError.NotFound);
  }

  /**
   * `verifyMapAndStore` returns null (TODO refactor) when mapping is known.
   */
  @test
  verifyMapAndStoreReturnsForKnownMapping() {
    const svc = this.makeService({ "*": ["*"] });
    const ctx: any = { parameter: () => "anything" };
    assert.strictEqual((svc as any).verifyMapAndStore(ctx), null);
  }

  /**
   * `getOperationName` strips the "binary"-cased name down to "".
   */
  @test
  getOperationName() {
    const svc = this.makeService();
    (svc as any).name = "Binary";
    assert.strictEqual((svc as any).getOperationName(), "");
    (svc as any).name = "myStore";
    assert.strictEqual((svc as any).getOperationName(), "myStore");
  }

  /**
   * BinaryNotFoundError is a CodeError with the BINARY_NOTFOUND code.
   */
  @test
  binaryNotFoundError() {
    const err = new BinaryNotFoundError("h", "store");
    assert.ok(err instanceof WebdaError.CodeError);
    assert.match(err.message, /Binary not found h BinaryService\(store\)/);
  }
}

/**
 * Minimal repository: `Delete` before, `Deleted` after, like the event repository
 */
class FakeRepository extends EventEmitter {
  objects = new Map<string, any>();
  failDelete = false;

  async get(id: string) {
    return this.objects.get(id);
  }

  async emitAsync(event: string, data: any) {
    for (const listener of this.listeners(event)) {
      await listener(data);
    }
  }

  async delete(id: string) {
    await this.emitAsync("Delete", { object_id: id });
    if (this.failDelete) {
      throw new Error("delete failed");
    }
    this.objects.delete(id);
    await this.emitAsync("Deleted", { object_id: id });
  }
}

class CascadeService extends BinaryService {
  repo = new FakeRepository();
  cascade = sinon.stub().resolves();
  async store(): Promise<void> {}
  async getUsageCount(): Promise<number> {
    return 0;
  }
  async delete(): Promise<void> {}
  async _get(): Promise<any> {}
  async cascadeDelete(info: BinaryMap, uuid: string, attribute: string, model: string): Promise<void> {
    await this.cascade(info, uuid, attribute, model);
  }
  protected getRepository(): any {
    return this.repo;
  }
}

@suite
class BinaryCascadeTest extends WebdaApplicationTest {
  makeService(models: any = { "*": ["*"] }): CascadeService {
    const svc = new CascadeService("cascade", new BinaryParameters().load({ models }));
    (svc as any).metrics = { upload: { inc() {} }, download: { inc() {} }, delete: { inc() {} } };
    return svc;
  }

  holder(files: string[]) {
    return new PhotoHolder({
      uuid: "a",
      photos: files.map(hash => ({ hash, size: 1, mimetype: "t", name: hash }))
    });
  }

  @test
  async onlyTheModelsAreReadAtStart() {
    const svc = this.makeService();
    svc.resolve();
    await svc.init();
    assert.deepStrictEqual(ServiceParameters.getStartReads(svc.getParameters()), ["models"]);
  }

  @test
  async deleteCascades() {
    const svc = this.makeService();
    svc.repo.objects.set("a", this.holder(["h1", "h2"]));
    (svc as any).hookDelete(PhotoHolder, ["photos"]);
    await svc.repo.delete("a");
    assert.deepStrictEqual(
      svc.cascade
        .getCalls()
        .map(c => c.args[0].hash)
        .sort(),
      ["h1", "h2"]
    );
    assert.strictEqual(svc.cascade.getCall(0).args[1], "a");
    // The attribute holding the binary: only the exact usage marker of the deleted owner is removed
    assert.deepStrictEqual(
      svc.cascade.getCalls().map(c => c.args[2]),
      ["photos", "photos"]
    );
    assert.ok(svc.cascade.getCalls().every(c => typeof c.args[3] === "string" && c.args[3] !== ""));
    assert.strictEqual((svc as any).pendingDeletes.size, 0);
  }

  @test
  async failedDeleteKeepsFiles() {
    const svc = this.makeService();
    svc.repo.objects.set("a", this.holder(["h1"]));
    svc.repo.failDelete = true;
    (svc as any).hookDelete(PhotoHolder, ["photos"]);
    await assert.rejects(() => svc.repo.delete("a"), /delete failed/);
    assert.strictEqual(svc.cascade.callCount, 0);
    // Dropped on the next Delete of the same id
    svc.repo.failDelete = false;
    svc.repo.objects.set("a", this.holder([]));
    await svc.repo.delete("a");
    assert.strictEqual(svc.cascade.callCount, 0);
    assert.strictEqual((svc as any).pendingDeletes.size, 0);
  }

  @test
  async missingObjectIgnored() {
    const svc = this.makeService();
    (svc as any).hookDelete(PhotoHolder, ["photos"]);
    await svc.repo.delete("nope");
    assert.strictEqual(svc.cascade.callCount, 0);
  }

  @test
  async ownership() {
    const model = { Metadata: { Identifier: "WebdaTest/PhotoHolder" } };
    const owner = this.makeService({ "WebdaTest/PhotoHolder": ["photos"] });
    const other = this.makeService({ "Other/Model": ["x"] });
    const getBinaryStore = sinon.stub(useCore(), "getBinaryStore").returns(owner as any);
    try {
      assert.ok((owner as any).ownsAttribute(model, "photos"));
      assert.ok(!(other as any).ownsAttribute(model, "photos"));
      // handled by the map but resolved to another service
      const wildcard = this.makeService();
      assert.ok(!(wildcard as any).ownsAttribute(model, "photos"));
    } finally {
      getBinaryStore.restore();
    }
  }

  @test
  async loadErrorIsLoggedNotSwallowed() {
    const svc = this.makeService();
    const log = sinon.stub(svc, "log");
    (svc as any).hookDelete(PhotoHolder, ["photos"]);
    // A failing read of an object that exists is reported, and does not block the delete
    svc.repo.objects.set("a", this.holder(["h1"]));
    svc.repo.get = async () => {
      throw new Error("db down");
    };
    svc.repo.exists = async (id: string) => svc.repo.objects.has(id);
    await svc.repo.delete("a");
    assert.ok(log.getCalls().some(c => c.args[0] === "WARN"));
    // A failing existence check is reported too
    log.resetHistory();
    svc.repo.exists = async () => {
      throw new Error("db down");
    };
    await svc.repo.delete("a");
    assert.ok(log.getCalls().some(c => c.args[0] === "WARN"));
  }

  /**
   * A real MemoryRepository miss throws an untyped error: it must stay silent
   */
  @test
  async missingObjectIsSilent() {
    const svc = this.makeService();
    const log = sinon.stub(svc, "log");
    const memory = new MemoryRepository(PhotoHolder as any, ["uuid"]);
    svc.repo.get = (id: string) => memory.get(id as any) as any;
    svc.repo.exists = (id: string) => memory.exists(id as any);
    (svc as any).hookDelete(PhotoHolder, ["photos"]);
    await svc.repo.delete("nope");
    assert.strictEqual(log.callCount, 0);
    assert.strictEqual(svc.cascade.callCount, 0);
  }

  @test
  async failingCascadeIsIsolated() {
    const svc = this.makeService();
    const log = sinon.stub(svc, "log");
    svc.repo.objects.set("a", this.holder(["h1", "h2"]));
    svc.cascade.onFirstCall().rejects(new Error("boom"));
    (svc as any).hookDelete(PhotoHolder, ["photos"]);
    await svc.repo.delete("a");
    assert.strictEqual(svc.cascade.callCount, 2);
    assert.ok(log.getCalls().some(c => c.args[0] === "WARN"));
  }

  /**
   * A single `Binary` attribute cascades when it holds a hash; an empty one and an unset collection are skipped.
   * An object without `getUUID` is keyed by its id, an unregistered class by the hooked model's identifier
   */
  @test
  async deleteCascadesSingleBinaries() {
    const svc = this.makeService();
    const parent = makeFakeParent();
    const model = { Metadata: { Identifier: "Test/Single" } };
    const object = Object.assign(
      Object.create({
        constructor: {
          Metadata: { Relations: { behaviors: [{ attribute: "items", behavior: "Webda/BinariesImpl" }] } }
        }
      }),
      {
        avatar: makeBinary({ instance: parent, attribute: "avatar" }, svc, { hash: "h3", size: 1 }),
        empty: makeBinary({ instance: parent, attribute: "empty" }, svc),
        items: undefined
      }
    );
    svc.repo.objects.set("b", object);
    (svc as any).hookDelete(model, ["avatar", "empty", "items"]);
    await svc.repo.delete("b");
    assert.deepStrictEqual(
      svc.cascade.getCalls().map(c => [c.args[0].hash, c.args[1], c.args[2], c.args[3]]),
      [["h3", "b", "avatar", "Test/Single"]]
    );
  }

  /**
   * An attribute no registered service resolves is not owned
   */
  @test
  async ownershipWithoutResolvingService() {
    const svc = this.makeService({ "WebdaTest/PhotoHolder": ["photos"] });
    const getBinaryStore = sinon.stub(useCore(), "getBinaryStore").throws(new Error("no binary store"));
    try {
      assert.ok(!(svc as any).ownsAttribute({ Metadata: { Identifier: "WebdaTest/PhotoHolder" } }, "photos"));
    } finally {
      getBinaryStore.restore();
    }
  }

  /**
   * Outside of an application there is no model to follow; a model whose hook fails is reported and retried
   */
  @test
  async initWithoutApplicationOrFailingHook() {
    const svc = this.makeService();
    const getModels = sinon.stub(useApplication(), "getModels").throws(new Error("no application"));
    try {
      assert.strictEqual(await svc.init(), svc);
    } finally {
      getModels.restore();
    }
    const models: any = useApplication().getModels();
    models["Test/FailingHook"] = {
      Metadata: { Identifier: "Test/FailingHook", Relations: { behaviors: [{ attribute: "files" }] } }
    };
    const log = sinon.stub(svc, "log");
    const owns = sinon
      .stub(svc as any, "ownsAttribute")
      .callsFake((model: any) => model === models["Test/FailingHook"]);
    const hook = sinon.stub(svc as any, "hookDelete").throws(new Error("no repository"));
    try {
      await svc.init();
      assert.ok(log.getCalls().some(c => c.args[0] === "WARN" && /Test\/FailingHook/.test(c.args[1])));
      assert.ok(!(svc as any).hookedModels.has("Test/FailingHook"), "retried by a later init");
      hook.resetBehavior();
      await svc.init();
      assert.ok((svc as any).hookedModels.has("Test/FailingHook"));
    } finally {
      owns.restore();
      hook.restore();
      delete models["Test/FailingHook"];
    }
  }

  /**
   * A `BinariesImpl` subclass serializes as a plain array and, hydrated, exposes its parent
   */
  @test
  photoLikeSerializesAsAnArray() {
    const holder = this.holder([]);
    assert.ok(holder.photos instanceof PhotoLike);
    assert.ok(holder.photos.parent, "the hydrated behavior knows its parent");
    const photos = new PhotoLike();
    photos.push({ hash: "h1", size: 1, name: "h1", mimetype: "t" } as any);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(photos)), [
      { hash: "h1", size: 1, name: "h1", mimetype: "t", metadata: {} }
    ]);
  }

  /**
   * End to end: `init()` discovers the model, filters its behavior attributes, hooks the real event repository
   * once (a second `init()` does not duplicate it) and a real repository delete cascades the binaries
   */
  @test
  async initHooksRealRepository() {
    class RealCascadeService extends CascadeService {
      protected getRepository(model: any): any {
        return useRepository(model);
      }
    }
    const svc = new RealCascadeService("cascade", new BinaryParameters().load({}));
    const models: any = useApplication().getModels();
    const previousMetadata = Object.getOwnPropertyDescriptor(PhotoHolder, "Metadata");
    const previousRepo = Repositories.get(PhotoHolder);
    Object.defineProperty(PhotoHolder, "Metadata", {
      value: {
        Identifier: "WebdaTest/PhotoHolder",
        PrimaryKey: ["uuid"],
        Relations: { behaviors: [{ attribute: "photos", behavior: "Test/PhotoLike" }] }
      },
      configurable: true
    });
    models["WebdaTest/PhotoHolder"] = PhotoHolder;
    const stub = sinon.stub(useCore(), "getBinaryStore").returns(svc as any);
    try {
      (PhotoHolder as any).registerSerializer(true, "WebdaTest/PhotoHolder");
      const memory = new MemoryRepository(PhotoHolder as any, ["uuid"]);
      const repo = new EventRepository(PhotoHolder as any, ["uuid"], memory as any);
      registerRepository(PhotoHolder as any, repo as any);
      await memory.create(this.holder(["h1", "h2"]) as any);
      const on = sinon.spy(repo as any, "on");
      await svc.init();
      await svc.init();
      assert.strictEqual(on.getCalls().filter(c => c.args[0] === "Delete").length, 1);
      assert.strictEqual(on.getCalls().filter(c => c.args[0] === "Deleted").length, 1);
      await repo.delete("a" as any);
      assert.deepStrictEqual(
        svc.cascade
          .getCalls()
          .map(c => c.args[0].hash)
          .sort(),
        ["h1", "h2"]
      );
      assert.strictEqual(svc.cascade.getCall(0).args[1], "a");
      assert.deepStrictEqual(
        svc.cascade.getCalls().map(c => [c.args[2], c.args[3]]),
        [
          ["photos", "WebdaTest/PhotoHolder"],
          ["photos", "WebdaTest/PhotoHolder"]
        ]
      );
    } finally {
      stub.restore();
      delete models["WebdaTest/PhotoHolder"];
      if (previousMetadata) Object.defineProperty(PhotoHolder, "Metadata", previousMetadata);
      else delete (PhotoHolder as any).Metadata;
      if (previousRepo) Repositories.set(PhotoHolder as any, previousRepo);
      else Repositories.delete(PhotoHolder as any);
    }
  }

  @test
  async additionalBinaryCoverage() {
    const svc = new CascadeService("cascade-extra", new BinaryParameters().load({}));
    svc.initMetrics();
    const stub = sinon.stub(useCore(), "getBinaryStore").returns(svc as any);
    try {
      // 1. new Binary() with no args and with (attribute, model) + transformer-injected parent getter
      const bEmpty = new Binary();
      assert.strictEqual(bEmpty.isEmpty(), true);
      assert.strictEqual((bEmpty as any).parent, undefined);
      assert.strictEqual((new BinariesImpl() as any).parent, undefined);
      const modelUndef: any = {};
      const bEagerUndef = new Binary("image", modelUndef);
      assert.strictEqual(bEagerUndef.isEmpty(), true);
      const modelPop: any = { image: { hash: "h1", size: 5 } };
      const bEagerPop = new Binary("image", modelPop);
      assert.strictEqual(bEagerPop.isEmpty(), false);

      // 2. Orphan Binary / BinariesImpl missing parent errors
      await runWithCtx({}, async () => {
        await assert.rejects(
          () => bEmpty.attachChallenge({ hash: "a", challenge: "b" } as any),
          /parent not yet wired/
        );
        await assert.rejects(() => bEmpty.setMetadata("a", {} as any), /parent not yet wired/);
        const orphans = new BinariesImpl();
        await assert.rejects(
          () => orphans.attachChallenge({ hash: "a", challenge: "b" } as any),
          /parent not yet wired/
        );
      });

      // 3. Binary.download and BinariesImpl.get direct streaming when getRedirectUrlFromObject returns null
      const parent = { instance: makeFakeParent(), attribute: "image" };
      const streamService = makeServiceStub({
        getRedirectUrlFromObject: sinon.stub().resolves(null),
        get: sinon.stub().callsFake(async () => Readable.from(Buffer.from("streamed")))
      });
      const bStream = makeBinary(parent, streamService, { hash: "h1", size: 8 });
      await runWithCtx({}, async ctx => {
        const out = new PassThrough();
        const chunks: Buffer[] = [];
        out.on("data", c => chunks.push(Buffer.from(c)));
        (ctx as any)._stream = out;
        (ctx as any).writeHead = sinon.stub();
        await bStream.download();
        assert.strictEqual(Buffer.concat(chunks).toString(), "streamed");
      });

      const bsStream = makeBinaries(parent, streamService);
      bsStream.push(new BinariesItem(bsStream, { hash: "h1", size: 8 } as any));
      await runWithCtx({}, async ctx => {
        const out = new PassThrough();
        const chunks: Buffer[] = [];
        out.on("data", c => chunks.push(Buffer.from(c)));
        (ctx as any)._stream = out;
        (ctx as any).writeHead = sinon.stub();
        await bsStream.get(0);
        assert.strictEqual(Buffer.concat(chunks).toString(), "streamed");
      });

      // 4. downloadTo error path when writeStream fails: with a real stream to pipe, the rejection can only come
      // from the write error handler (without one, pipe() threw first and the handler ran after the test, or not)
      sinon.stub(svc, "_get").callsFake(async () => Readable.from(Buffer.from("payload")));
      await assert.rejects(
        () => svc.downloadTo({ hash: "h1" } as any, "/nonexistent-dir-webda/out.bin"),
        (err: any) => err.code === "ENOENT"
      );
    } finally {
      stub.restore();
    }
  }
}
