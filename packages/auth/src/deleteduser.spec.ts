import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Ident, RevokedAccess, runAsSystem, User } from "@webda/core";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { EmailTest } from "./test/emailtest.js";

/**
 * What logs a user in goes away with the user
 */
@suite
class DeletedUserTest extends EmailTest {
  /** @override */
  async beforeEach() {
    await super.beforeEach();
    this.email.getParameters().verification = "none";
  }

  /**
   * Register a user with a password and a Google identity
   * @param email - address
   * @returns user id and refresh token
   */
  async owner(email: string): Promise<{ uuid: string; refreshToken: string }> {
    const { user, refreshToken }: any = await this.op("Auth.Email.Register", { email, password: "longenough" });
    await runAsSystem(async () => {
      const ident = new Ident({ ...Ident.key(email, "google"), email } as any);
      ident.setUser(user.uuid);
      await Ident.getRepository().create(ident);
    });
    return { uuid: user.uuid, refreshToken };
  }

  @test
  async deletedUserIsForgotten() {
    const a = await this.owner("gone@x.com");
    const { refreshToken } = a;
    const b = await this.owner("stays@x.com");
    await runAsSystem(() => User.ref(a.uuid).delete());
    const left = async (uuid: string) => (await Ident.query("_user = ?", [uuid])).results.length;
    assert.deepStrictEqual([await left(a.uuid), await left(b.uuid)], [0, 2]);
    assert.ok(await RevokedAccess.ref({ key: `user:${a.uuid}` } as any).exists());
    await assert.rejects(() => this.op("Auth.Refresh", { refreshToken }), { code: "TOKEN_INVALID" });
    // The address and the identity are free again
    const again: any = await this.op("Auth.Email.Register", { email: "gone@x.com", password: "longenough" });
    assert.notStrictEqual(again.user.uuid, a.uuid);

    // A failure is logged, the user is deleted all the same
    const query = (this.auth as any).listIdents;
    (this.auth as any).listIdents = async () => {
      throw new Error("ident store down");
    };
    const logger = new MemoryLogger(useWorkerOutput(), "ERROR");
    try {
      await runAsSystem(() => User.ref(b.uuid).delete());
    } finally {
      logger.close();
      (this.auth as any).listIdents = query;
    }
    assert.ok(JSON.stringify(logger.getLogs()).includes(`deleted user ${b.uuid}`));
    assert.strictEqual(await left(b.uuid), 2);
  }

  @test
  async deletionsAreWatchedOnce() {
    const forgotten: string[] = [];
    const forget = (this.auth as any).forgetUser;
    (this.auth as any).forgetUser = async (id: string) => {
      forgotten.push(id);
    };
    try {
      await this.auth.init();
      const a = await this.owner("once@x.com");
      await runAsSystem(() => User.ref(a.uuid).delete());
      assert.deepStrictEqual(forgotten, [a.uuid]);
      const b = await this.owner("stopped@x.com");
      await this.auth.stop();
      await runAsSystem(() => User.ref(b.uuid).delete());
      assert.strictEqual(forgotten.length, 1);
      await this.auth.stop();
    } finally {
      (this.auth as any).forgetUser = forget;
      this.auth.resolve();
      await this.auth.init();
    }
  }
}
