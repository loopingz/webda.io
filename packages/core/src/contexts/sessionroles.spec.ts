import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { WebdaApplicationTest } from "../test/application.js";
import { registerUserResolver } from "../core/hooks.js";
import { checkOperationPermission } from "../core/operations.js";
import { User } from "../models/user.model.js";
import { RoleModel } from "../models/rolemodel.model.js";
import { clearSessionRoles, refreshSessionRoles, setSessionRolesMaxAge } from "./sessionroles.js";

/** A model only an admin reads */
class Vault extends (RoleModel as any) {
  /**
   * @returns the role each action needs
   */
  getRolesMap() {
    return { get: "admin" };
  }
}

const ADMIN_ONLY: any = { id: "Vault.Get", permission: "roles CONTAINS 'admin'" };

/**
 * The roles of a session are the roles of the user it is logged as, as the user has them now
 */
@suite
class SessionRolesTest extends WebdaApplicationTest {
  roles: Record<string, string[] | undefined> = {};
  resolved: string[] = [];

  getTestConfiguration() {
    return { parameters: { ignoreBeans: true }, services: {} };
  }

  async beforeEach() {
    await super.beforeEach();
    this.roles = { admin1: ["admin"], bob: [] };
    this.resolved = [];
    registerUserResolver({
      resolve: async id => {
        this.resolved.push(id);
        return id in this.roles ? ({ getUUID: () => id, getRoles: () => this.roles[id] } as any) : undefined;
      }
    });
    setSessionRolesMaxAge(10000);
  }

  async afterEach() {
    vi.useRealTimers();
    registerUserResolver(undefined);
    setSessionRolesMaxAge(10000);
  }

  @test
  async anotherUserOnTheSameSessionGetsItsOwnRoles() {
    const ctx = await this.newContext();
    const session = ctx.newSession();
    const vault: any = new (Vault as any)();
    session.login("admin1", "email");
    assert.strictEqual(await vault.canAct(ctx, "get"), true);
    assert.strictEqual(checkOperationPermission(ctx, "Vault.Get", ADMIN_ONLY), true);
    // Without a logout in between
    session.login("bob", "email");
    assert.strictEqual(session.roles, undefined);
    assert.strictEqual(checkOperationPermission(ctx, "Vault.Get", ADMIN_ONLY), false);
    assert.strictEqual(await vault.canAct(ctx, "get"), "No permission");
    assert.deepStrictEqual(session.roles, []);
    assert.strictEqual((await ctx.getCurrentUser()).getUUID(), "bob");
    session.logout();
    await assert.rejects(() => vault.canAct(ctx, "get"), /No user/);
    assert.strictEqual(await vault.canAct(ctx, "delete"), "No permission for this action defined");
  }

  @test
  async aRemovedRoleStopsWorking() {
    vi.useFakeTimers({ toFake: ["Date"] });
    const ctx = await this.newContext();
    const session = ctx.newSession();
    const vault: any = new (Vault as any)();
    session.login("admin1", "email");
    assert.strictEqual(await vault.canAct(ctx, "get"), true);
    this.roles.admin1 = [];
    // Reused for a bounded time, then read again from the user
    vi.advanceTimersByTime(9999);
    assert.strictEqual(await vault.canAct(ctx, "get"), true);
    vi.advanceTimersByTime(1);
    assert.strictEqual(await vault.canAct(ctx, "get"), "No permission");
    assert.strictEqual(checkOperationPermission(ctx, "Vault.Get", ADMIN_ONLY), false);
    // A role added is seen the same way, on another request of the same session
    this.roles.admin1 = ["admin"];
    const next = await this.newContext();
    await next.init();
    next.getSession().login("admin1", "email");
    next.getSession().roles = [];
    assert.deepStrictEqual(await refreshSessionRoles(next), []);
    clearSessionRoles("admin1");
    assert.deepStrictEqual(await refreshSessionRoles(next), ["admin"]);
    this.roles.admin1 = [];
    clearSessionRoles();
    assert.deepStrictEqual(await refreshSessionRoles(next), []);
    // Every request reads the user
    setSessionRolesMaxAge(0);
    this.roles.admin1 = ["admin"];
    assert.deepStrictEqual(await refreshSessionRoles(next), ["admin"]);
    this.roles.admin1 = undefined;
    const last = await this.newContext();
    last.newSession().login("admin1", "email");
    assert.strictEqual(await refreshSessionRoles(last), undefined);
  }

  @test
  async sessionsThatDoNotCopyAUser() {
    const ctx = await this.newContext();
    const session = ctx.newSession();
    // Anonymous
    assert.strictEqual(await refreshSessionRoles(ctx), undefined);
    assert.deepStrictEqual(this.resolved, []);
    // The roles a credential asserts are kept: it is verified on every request
    session.login("bob", "email");
    session.stateless = true;
    session.roles = ["reader"];
    assert.deepStrictEqual(await refreshSessionRoles(ctx), ["reader"]);
    assert.deepStrictEqual(this.resolved, []);
    // A user object without roles to give
    session.stateless = false;
    registerUserResolver({ resolve: async () => ({ getUUID: () => "bob" }) as any });
    session.roles = ["kept"];
    assert.deepStrictEqual(await refreshSessionRoles(ctx), ["kept"]);
    // No session at all
    assert.strictEqual(await refreshSessionRoles({ getSession: () => undefined } as any), undefined);
    assert.strictEqual(await refreshSessionRoles({} as any), undefined);
    // A context that cannot give its user
    const partial: any = { getSession: () => session, getCurrentUserId: () => "bob" };
    assert.deepStrictEqual(await refreshSessionRoles(partial), ["kept"]);
    // The system is not a user
    const system: any = { getSession: () => session, isGlobalContext: () => true, getCurrentUserId: () => "system" };
    assert.deepStrictEqual(await refreshSessionRoles(system), ["kept"]);
  }

  @test
  async aUserThatCannotBeReadHasNoRole() {
    const ctx = await this.newContext();
    const session = ctx.newSession();
    session.login("admin1", "email");
    assert.deepStrictEqual(await refreshSessionRoles(ctx), ["admin"]);
    // Deleted
    delete this.roles.admin1;
    clearSessionRoles("admin1");
    assert.strictEqual(await refreshSessionRoles(ctx), undefined);
    assert.strictEqual(checkOperationPermission(ctx, "Vault.Get", ADMIN_ONLY), false);
    // Remembered like any other answer, until forgotten
    this.roles.admin1 = ["admin"];
    assert.strictEqual(await refreshSessionRoles(ctx), undefined);
    clearSessionRoles("admin1");
    assert.deepStrictEqual(await refreshSessionRoles(ctx), ["admin"]);
    clearSessionRoles("admin1");
    registerUserResolver({ resolve: () => Promise.reject(new Error("store is down")) });
    assert.strictEqual(await refreshSessionRoles(ctx), undefined);
  }

  @test
  async tokensOfTheApplicationFollowTheirUser() {
    const ctx = await this.newContext();
    const session = ctx.newSession();
    session.stateless = true;
    // A refresh family: the token was issued here, with the roles of that time
    session.login("bob", "email");
    session.roles = ["admin"];
    session.refreshFamily = "f1";
    assert.deepStrictEqual(await refreshSessionRoles(ctx), []);
    // A credential without roles
    const other = ctx.newSession();
    other.stateless = true;
    other.login("admin1", "email");
    assert.deepStrictEqual(await refreshSessionRoles(ctx), ["admin"]);
    this.roles.admin1 = [];
    clearSessionRoles("admin1");
    assert.deepStrictEqual(await refreshSessionRoles(ctx), []);
  }

  /**
   * @param id - the user
   * @returns a new request of a user
   */
  async requestOf(id: string) {
    const ctx = await this.newContext();
    ctx.newSession().login(id, "email");
    return ctx;
  }

  @test
  async everyAnswerIsReadOnce() {
    vi.useFakeTimers({ toFake: ["Date"] });
    const vault: any = new (Vault as any)();
    let answer: () => any;
    registerUserResolver({
      resolve: async id => {
        this.resolved.push(id);
        return answer();
      }
    });
    const failing = () => {
      throw new Error("store is down");
    };
    for (const [name, next, reusedFor] of [
      ["roles", () => ({ getRoles: () => ["admin"] }), 10000],
      ["no getRoles", () => ({}), 10000],
      ["base getRoles", () => new User(), 10000],
      ["deleted", () => undefined, 10000],
      ["failure", failing, 1000]
    ] as [string, () => any, number][]) {
      answer = next;
      clearSessionRoles();
      this.resolved = [];
      const ctx = await this.requestOf("admin1");
      for (let i = 0; i < 50; i++) await vault.canAct(ctx, "get").catch(() => {});
      assert.strictEqual(this.resolved.length, 1, `${name}: one request`);
      vi.advanceTimersByTime(reusedFor - 1);
      await refreshSessionRoles(await this.requestOf("admin1"));
      assert.strictEqual(this.resolved.length, 1, `${name}: the next request`);
      vi.advanceTimersByTime(1);
      // The request that read it does not read it again
      if (name === "failure") await refreshSessionRoles(ctx);
      assert.strictEqual(this.resolved.length, 1, `${name}: the same request`);
      await refreshSessionRoles(await this.requestOf("admin1"));
      assert.strictEqual(this.resolved.length, 2, `${name}: read again`);
    }
    // Without reuse between requests, a request still reads its user once
    setSessionRolesMaxAge(0);
    answer = () => ({ getRoles: () => ["admin"] });
    this.resolved = [];
    const ctx = await this.requestOf("admin1");
    for (let i = 0; i < 50; i++) await refreshSessionRoles(ctx);
    assert.strictEqual(this.resolved.length, 1);
    await refreshSessionRoles(await this.requestOf("admin1"));
    assert.strictEqual(this.resolved.length, 2);
    // A connection that stays open reads it again
    vi.advanceTimersByTime(10000);
    await refreshSessionRoles(ctx);
    assert.strictEqual(this.resolved.length, 3);
  }

  @test
  async requestsShareTheReadInFlight() {
    const answers: ((user: any) => void)[] = [];
    registerUserResolver({ resolve: () => new Promise<any>(resolve => answers.push(resolve)) });
    const contexts = await Promise.all(Array.from({ length: 100 }, () => this.requestOf("admin1")));
    const pending = contexts.map(ctx => refreshSessionRoles(ctx));
    await vi.waitFor(() => assert.strictEqual(answers.length, 1));
    // The role is removed while the user is being read: this read is not used
    clearSessionRoles("admin1");
    answers[0]({ getRoles: () => ["admin"] });
    await vi.waitFor(() => assert.strictEqual(answers.length, 2));
    answers[1]({ getRoles: () => [] });
    for (const roles of await Promise.all(pending)) assert.deepStrictEqual(roles, []);
    assert.strictEqual(answers.length, 2);
  }

  @test
  async aReadThatDoesNotAnswerFails() {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    registerUserResolver({ resolve: () => new Promise<any>(() => {}) });
    const ctx = await this.requestOf("admin1");
    const roles = refreshSessionRoles(ctx);
    await vi.advanceTimersByTimeAsync(5000);
    assert.strictEqual(await roles, undefined);
  }

  @test
  async rolesWrittenByTheApplicationAreKept() {
    vi.useFakeTimers({ toFake: ["Date"] });
    const vault: any = new (Vault as any)();
    registerUserResolver({ resolve: async () => new User() });
    const ctx = await this.requestOf("bob");
    // The model does not say anything about the roles
    assert.strictEqual(await vault.canAct(ctx, "get"), "No permission");
    ctx.getSession().login("bob", "email");
    ctx.getSession().roles = ["admin"];
    clearSessionRoles();
    assert.strictEqual(await vault.canAct(ctx, "get"), true);
    // A failure gives no role, and does not erase them
    registerUserResolver({ resolve: () => Promise.reject(new Error("store is down")) });
    clearSessionRoles();
    assert.strictEqual(await refreshSessionRoles(ctx), undefined);
    assert.strictEqual(checkOperationPermission(ctx, "Vault.Get", ADMIN_ONLY), false);
    registerUserResolver({ resolve: async () => new User() });
    clearSessionRoles();
    assert.deepStrictEqual(await refreshSessionRoles(ctx), ["admin"]);
    // The session is saved with them, for its user only
    registerUserResolver({ resolve: () => Promise.reject(new Error("store is down")) });
    for (const id of ["bob", "eve"]) {
      clearSessionRoles();
      ctx.getSession().login("bob", "email");
      ctx.getSession().roles = ["admin"];
      await refreshSessionRoles(ctx);
      if (id === "eve") ctx.getSession().login("eve", "email");
      ctx.setExtension("http", {});
      (ctx as any)._sessionSaved = false;
      await ctx.saveSession();
      assert.deepStrictEqual(ctx.getSession().roles, id === "bob" ? ["admin"] : undefined);
    }
    // A model that defines its roles decides
    class Member extends User {
      getRoles() {
        return ["member"];
      }
    }
    registerUserResolver({ resolve: async () => new Member() });
    clearSessionRoles();
    ctx.getSession().roles = ["admin"];
    assert.deepStrictEqual(await refreshSessionRoles(ctx), ["member"]);
  }

  @test
  async aContextWhoseReadWasDroppedForgetsToo() {
    const ctx = await this.requestOf("admin1");
    assert.deepStrictEqual(await refreshSessionRoles(ctx), ["admin"]);
    const other = await this.requestOf("bob");
    for (let i = 0; i < 1000; i++) {
      other.getSession().login(`u${i}`, "email");
      await refreshSessionRoles(other);
    }
    this.resolved = [];
    assert.deepStrictEqual(await refreshSessionRoles(ctx), ["admin"]);
    assert.deepStrictEqual(this.resolved, []);
    this.roles.admin1 = [];
    clearSessionRoles("admin1");
    assert.deepStrictEqual(await refreshSessionRoles(ctx), []);
  }

  @test
  async onlyAFewUsersAreKept() {
    const ctx = await this.newContext();
    ctx.newSession();
    for (let i = 0; i <= 1000; i++) {
      this.roles[`u${i}`] = ["r"];
      ctx.getSession().login(`u${i}`, "email");
      await refreshSessionRoles(ctx);
    }
    this.resolved = [];
    // The oldest was dropped, the others are still known
    ctx.getSession().login("u1", "email");
    await refreshSessionRoles(ctx);
    ctx.getSession().login("u0", "email");
    await refreshSessionRoles(ctx);
    assert.deepStrictEqual(this.resolved, ["u0"]);
  }
}
