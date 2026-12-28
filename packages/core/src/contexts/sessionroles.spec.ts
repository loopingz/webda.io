import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { WebdaApplicationTest } from "../test/application.js";
import { registerUserResolver } from "../core/hooks.js";
import { checkOperationPermission } from "../core/operations.js";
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
    assert.strictEqual(await refreshSessionRoles(next), undefined);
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
    // Nothing is remembered: it is seen as soon as it is back
    this.roles.admin1 = ["admin"];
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
