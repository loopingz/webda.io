import { suite, test } from "@webda/test";
import * as assert from "assert";
import { InstanceCache, ProcessCache, SessionCache, ContextCache } from "./cache.js";
import { runWithInstanceStorage } from "../core/instancestorage.js";
import { runWithContext } from "../contexts/execution.js";
import { ModelDefinition } from "../models/types.js";
import { TestIdent } from "../test/objects.js";
import { User } from "../models/user.model.js";
import { markKeptOnServer, Session } from "../session/session.js";
import { useModelId } from "../application/hooks.js";
import { WebdaInternalTest } from "../test/index.js";
import * as util from "util";

let callCount = 0;
function processKey(method: string, args: any[]) {
  return args[0];
}

/**
 * Test the cache
 */
class MyObject {
  @InstanceCache()
  method(argument1: string, argument2: any) {
    callCount++;
    return callCount;
  }
  @InstanceCache()
  static method2(arg: string) {
    callCount++;
    return callCount;
  }
  @InstanceCache({
    methodKeyGenerator: (method: string, args: any[]) => {
      console.log("Return", util.inspect(args[0]));
      return util.inspect(args[0]);
    }
  })
  modelMethod(arg: ModelDefinition) {
    console.log("modelMethod", JSON.stringify(arg), arg);
    callCount++;
    return callCount;
  }
  @ProcessCache({
    methodKeyGenerator: processKey
  })
  processCachedMethod(argument1: string, argument2: any) {
    callCount++;
    return callCount;
  }
  @ContextCache()
  contextCachedMethod(argument1: string, argument2: any) {
    callCount++;
    return callCount;
  }
  @SessionCache({ classKeyGenerator: () => "report:1" })
  namedCachedMethod() {
    return ++callCount;
  }
  @SessionCache()
  sessionCachedMethod(argument1: string, argument2: any) {
    callCount++;
    return callCount;
  }
}

/** What `@SessionCache()` takes for a service: an object with a name and parameters */
class NamedService {
  parameters = {};
  /** @param name - the name of the service */
  constructor(protected name: string) {}
  /** @returns the name of the service */
  getName() {
    return this.name;
  }
  @SessionCache()
  plan(_name: string) {
    return ++callCount;
  }
  @SessionCache()
  async quota() {
    return { left: ++callCount };
  }
  @SessionCache()
  since() {
    callCount++;
    return new Date();
  }
  @SessionCache()
  shape(kind: string): any {
    callCount++;
    return {
      number: 1.5,
      nan: NaN,
      list: [1, "a", null, true],
      nested: { a: { b: [1] } },
      bare: Object.assign(Object.create(null), { a: 1 }),
      call: () => 1,
      holder: { at: new Date() },
      nothing: undefined
    }[kind];
  }
  @SessionCache({ ttl: 1000 })
  short() {
    return ++callCount;
  }
}

/** A model with a cached method */
class CachedUser extends User {
  @SessionCache()
  label() {
    return this.getUUID();
  }
}

@suite
class CacheTest {
  @test
  async instanceCache() {
    return runWithInstanceStorage({}, async () => {
      const obj1 = new MyObject();
      const obj2 = new MyObject();
      assert.strictEqual(obj1.method("test", 1), 1);
      assert.strictEqual(obj1.method("test", 1), 1);
      assert.strictEqual(obj2.method("test", 1), 2);
      assert.strictEqual(obj2.method("test", 1), 2);
      MyObject.method2("test");
      assert.strictEqual(callCount, 3);
      MyObject.method2("test");
      assert.strictEqual(callCount, 3);
      MyObject.method2("test2");
      assert.strictEqual(callCount, 4);
      assert.strictEqual(obj2.method("test", 2), 5);
      assert.strictEqual(obj2.method("test", 2), 5);
    });
  }

  @test
  async instanceCacheWithModel() {
    return runWithInstanceStorage({}, async () => {
      callCount = 0;
      const obj1 = new MyObject();
      obj1.modelMethod(TestIdent as any);
      assert.strictEqual(callCount, 1);
      obj1.modelMethod(TestIdent as any);
      assert.strictEqual(callCount, 1);
      obj1.modelMethod(TestIdent as any);
      assert.strictEqual(callCount, 1);
      obj1.modelMethod(User as any);
      assert.strictEqual(callCount, 2);
    });
  }

  @test
  processCache() {
    const obj = new MyObject();
    callCount = 0;
    assert.strictEqual(obj.processCachedMethod("test", 1), 1);
    assert.strictEqual(obj.processCachedMethod("test", 1), 1);
    assert.strictEqual(obj.processCachedMethod("test", 2), 1);
    assert.strictEqual(obj.processCachedMethod("test2", 2), 2);
  }

  @test
  async contextCache() {
    const fakeContext: any = {};
    const fakeContext2: any = {};
    const obj = new MyObject();
    callCount = 0;
    await runWithContext(fakeContext, async () => {
      assert.strictEqual(obj.contextCachedMethod("test", 1), 1);
      assert.strictEqual(obj.contextCachedMethod("test", 1), 1);
      assert.strictEqual(obj.contextCachedMethod("test", 2), 2);
      assert.strictEqual(obj.contextCachedMethod("test", 2), 2);
      await runWithContext(fakeContext2, async () => {
        assert.strictEqual(obj.contextCachedMethod("test", 2), 3);
        assert.strictEqual(obj.contextCachedMethod("test", 2), 3);
      });
    });
  }

  @test
  async sessionCache() {
    const session1 = {};
    const session2 = {};
    const fakeContext: any = {
      getSession: () => session1
    };
    const obj = new MyObject();
    callCount = 0;
    await runWithContext(fakeContext, async () => {
      assert.strictEqual(obj.sessionCachedMethod("test", 1), 1);
      assert.strictEqual(obj.sessionCachedMethod("test", 1), 1);
      assert.strictEqual(obj.sessionCachedMethod("test", 2), 2);
      assert.strictEqual(obj.sessionCachedMethod("test", 2), 2);
      fakeContext.getSession = () => session2;
      assert.strictEqual(obj.sessionCachedMethod("test", 2), 3);
      assert.strictEqual(obj.sessionCachedMethod("test", 2), 3);
      fakeContext.getSession = () => session1;
      SessionCache.clear(obj, "sessionCachedMethod", "test", 2);
      assert.strictEqual(obj.sessionCachedMethod("test", 1), 1);
      assert.strictEqual(obj.sessionCachedMethod("test", 2), 4);
      assert.strictEqual(obj.sessionCachedMethod("test", 2), 4);
      SessionCache.clearAll(obj, "sessionCachedMethod");
      assert.strictEqual(obj.sessionCachedMethod("test", 2), 5);
      assert.strictEqual(obj.sessionCachedMethod("test", 1), 6);
      assert.strictEqual(obj.sessionCachedMethod("test", 1), 6);
      assert.strictEqual(obj.sessionCachedMethod("test", 2), 5);
    });
  }

  @test
  async sessionCacheOfASessionInACookie() {
    // What a web context holds: the proxy that tracks the changes of the session
    const session = new Session().getProxy();
    session.userId = "user1";
    const service = new NamedService("Billing");
    const saved = JSON.stringify(session);
    callCount = 0;
    await runWithContext(<any>{ getSession: () => session }, async () => {
      assert.strictEqual(service.plan("pro"), 1);
      assert.strictEqual(service.plan("pro"), 1);
      assert.strictEqual(service.plan("free"), 2);
    });
    // Its user can read the cookie: the results stay in the request
    assert.strictEqual(JSON.stringify(session), saved);
    assert.ok(session.cache === undefined && !("caches" in session));
  }

  @test
  async sessionCacheOfASessionKeptOnTheServer() {
    /**
     * @param stored - what the store has of the session
     * @returns the session of a request
     */
    const request = (stored: any = {}) => {
      const loaded = Object.assign(new Session(), JSON.parse(JSON.stringify(stored)));
      markKeptOnServer(loaded);
      return loaded.getProxy();
    };
    const first = request({ userId: "user1" });
    callCount = 0;
    await runWithContext(<any>{ getSession: () => first }, async () => {
      const service = new NamedService("Billing");
      assert.strictEqual(service.plan("pro"), 1);
      assert.strictEqual(service.plan("pro"), 1);
      assert.deepStrictEqual(await service.quota(), { left: 2 });
      // Not plain data, and an object without a name: kept for the request only
      assert.ok(service.since() instanceof Date);
      assert.strictEqual(new MyObject().sessionCachedMethod("test", 1), 4);
    });
    assert.ok(first.isDirty());
    assert.deepStrictEqual(Object.keys(first.cache), ["service:Billing"]);
    assert.deepStrictEqual(
      Object.keys(first.cache["service:Billing"]).map(key => key.split("$")[0]),
      ["plan", "quota"]
    );

    // The next request, on any instance: another session object, another service object
    const second = request(first);
    await runWithContext(<any>{ getSession: () => second }, async () => {
      const service = new NamedService("Billing");
      assert.strictEqual(service.plan("pro"), 1);
      assert.deepStrictEqual(await service.quota(), { left: 2 });
      assert.strictEqual(callCount, 4);
      assert.ok(!second.isDirty());
      // Another service does not share them
      assert.strictEqual(new NamedService("Other").plan("pro"), 5);
      assert.ok(second.isDirty());
      // What is cleared leaves the session too
      SessionCache.clear(service, "plan", "pro");
      assert.deepStrictEqual(Object.keys(second.cache["service:Billing"]).length, 1);
      SessionCache.clearAll(service);
      assert.deepStrictEqual(Object.keys(second.cache), ["service:Other"]);
      SessionCache.clearAll(new NamedService("Unknown"));
      assert.strictEqual(service.plan("pro"), 6);
      // Another user: nothing of the previous one is left, in the session or in the request
      second.login("user2", "ident");
      assert.strictEqual(second.cache, undefined);
      assert.strictEqual(service.plan("pro"), 7);
      assert.deepStrictEqual(Object.keys(second.cache), ["service:Billing"]);
      second.logout();
      assert.strictEqual(second.cache, undefined);
      // Nobody: no record is written for a visitor
      assert.strictEqual(service.plan("pro"), 8);
      assert.strictEqual(second.cache, undefined);
    });

    // Only what comes back the same from the store is written
    const shapes = request({ userId: "user1" });
    await runWithContext(<any>{ getSession: () => shapes }, async () => {
      const service = new NamedService("Shapes");
      const plain = ["number", "list", "nested", "bare", "nothing"];
      [...plain, "nan", "call", "holder"].forEach(kind => service.shape(kind));
      assert.strictEqual(Object.keys(shapes.cache["service:Shapes"]).length, plain.length);
      // An object without a name is cleared from the request only
      const anonymous = new MyObject();
      anonymous.sessionCachedMethod("test", 1);
      SessionCache.clearAll(anonymous);
      assert.deepStrictEqual(Object.keys(shapes.cache), ["service:Shapes"]);
      // Unless it is given a name
      anonymous.namedCachedMethod();
      assert.deepStrictEqual(Object.keys(shapes.cache), ["service:Shapes", "report:1"]);
    });
    callCount = 8;

    // A result that expired is computed again
    const third = request({ userId: "user1" });
    await runWithContext(<any>{ getSession: () => third }, async () => {
      const service = new NamedService("Billing");
      assert.strictEqual(service.short(), 9);
      const [key] = Object.keys(third.cache["service:Billing"]);
      assert.strictEqual(third.cache["service:Billing"][key].ttl, 1000);
    });
    const expired = JSON.parse(JSON.stringify(third));
    Object.values<any>(expired.cache["service:Billing"])[0].timestamp -= 2000;
    const fourth = request(expired);
    await runWithContext(<any>{ getSession: () => fourth }, async () => {
      assert.strictEqual(new NamedService("Billing").short(), 10);
    });
  }
}

/** A model is named by its identifier and its key */
@suite
class SessionCacheModelTest extends WebdaInternalTest {
  @test
  async modelsAreNamedByTheirKey() {
    const session = Object.assign(new Session(), { userId: "user1" });
    markKeptOnServer(session);
    const proxy = session.getProxy();
    await runWithContext(<any>{ getSession: () => proxy }, async () => {
      this.registerModel(CachedUser, "WebdaTest/CachedUser");
      const user = new CachedUser({ uuid: "u1" } as any);
      assert.strictEqual(user.label(), "u1");
      assert.deepStrictEqual(Object.keys(proxy.cache), [`model:${useModelId(user)}:u1`]);
    });
  }
}
