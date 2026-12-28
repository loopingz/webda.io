import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { MemoryRepository } from "@webda/models";
import { runAsSystem } from "../contexts/execution.js";
import { InvalidMfaCode } from "../errors/mfa.js";
import { WebdaApplicationTest } from "../test/application.js";
import { checkAccountWrites } from "../test/accountwrites.js";
import { registerSecondFactor } from "./mfa.model.js";
import { Ident } from "./ident.model.js";
import { SimpleUser } from "./simpleuser.model.js";
import { User } from "./user.model.js";

@suite
class AccountWritesTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: { UserStore: { type: "Webda/MemoryStore", models: ["Webda/User", "Webda/Ident"] } }
    };
  }

  @test({ timeout: 120000 })
  async memory() {
    await checkAccountWrites(
      { User, SimpleUser, Ident },
      (model, primaryKey) => new MemoryRepository(model, primaryKey)
    );
  }

  @test
  async factorsWrittenAllTheTime() {
    registerSecondFactor({
      method: "any",
      startEnrollment: async mfa => mfa.getFactor("any"),
      check: async () => true
    });
    await runAsSystem(async () => {
      const repo: any = User.getRepository();
      await repo.create(new User({ uuid: "busy" } as any));
      const { mfa } = await repo.get("busy");
      await mfa.startEnrollment("any");
      const patch = repo.patch.bind(repo);
      try {
        let writes = 0;
        repo.patch = async (key: any, data: any, ...condition: any[]) => {
          if ("mfa" in data) {
            const { factors } = (await repo.get(key)).mfa;
            await patch(key, { mfa: { factors, __revision: `other${writes++}` } });
          }
          return patch(key, data, ...condition);
        };
        await assert.rejects(() => mfa.confirmFactor("any", "code"), InvalidMfaCode);
        assert.strictEqual(writes, 6, "it should give up");
        repo.patch = async (key: any, data: any, ...condition: any[]) => {
          if ("mfa" in data) throw new Error("Unavailable");
          return patch(key, data, ...condition);
        };
        const { mfa: read } = await repo.get("busy");
        await assert.rejects(() => read.confirmFactor("any", "code"), /Unavailable/);
        assert.strictEqual(read.__revision, "other5", "nothing was written");
      } finally {
        delete repo.patch;
      }
    });
  }

  @test
  async failureOfTheStoreIsRaised() {
    await runAsSystem(async () => {
      const repo: any = User.getRepository();
      const user: any = new User({ uuid: "down" } as any);
      await user.password.set("first-password");
      await repo.create(user);
      const patch = repo.patch.bind(repo);
      repo.patch = async (key: any, data: any, ...condition: any[]) => {
        if ("password" in data) throw new Error("Unavailable");
        return patch(key, data, ...condition);
      };
      try {
        await assert.rejects(() => user.password.changeFrom("", "first-password", "second-password"), /Unavailable/);
      } finally {
        delete repo.patch;
      }
      assert.ok(await (await repo.get("down")).password.verify("first-password"));
    });
  }
}
