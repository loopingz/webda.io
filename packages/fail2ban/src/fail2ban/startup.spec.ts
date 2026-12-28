import { suite, test } from "@webda/test";
import { listOperationAuthorizers, runWithInstanceStorage } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import * as assert from "node:assert";
import { request } from "node:http";
import { Fail2BanService } from "./fail2ban.service.js";

/** Bans kept in a remote storage that can be down */
class RemoteFail2Ban extends Fail2BanService {
  static down = false;

  /** @override */
  async init(): Promise<this> {
    if (RemoteFail2Ban.down) throw new Error("connection refused");
    return super.init();
  }
}

/** The bans when their storage does not answer */
@suite
class Fail2BanStartupTest extends WebdaApplicationTest {
  /** @returns the configuration of the test */
  getTestConfiguration(): any {
    return {
      version: 4,
      parameters: { ignoreBeans: true },
      services: {
        Fail2Ban: { type: "WebdaTest/RemoteFail2Ban" },
        HttpServer: { type: "Webda/HttpServer", healthPath: "/healthz" }
      }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("WebdaTest/RemoteFail2Ban", RemoteFail2Ban as any);
  }

  /** The test starts its own application */
  async beforeAll(): Promise<void> {}

  /** Nothing to prepare */
  async beforeEach(): Promise<void> {}

  @test
  async refusesTheTrafficUntilItIsInitialized() {
    RemoteFail2Ban.down = true;
    await runWithInstanceStorage({}, async () => {
      const core: any = await this.buildWebda();
      core.retryDelay = 60000;
      try {
        await core.init();
        const server = core.getService("HttpServer");
        await server.start("127.0.0.1", 0);
        const health = () =>
          new Promise((resolve, reject) => {
            request(
              { hostname: "127.0.0.1", port: server.server.address().port, path: "/healthz", agent: false },
              res => {
                res.resume();
                resolve(res.statusCode);
              }
            )
              .on("error", reject)
              .end();
          });
        assert.strictEqual(await health(), 503);
        const authorizers = listOperationAuthorizers().length;
        RemoteFail2Ban.down = false;
        await core.retryFailedServices();
        assert.strictEqual(await health(), 200);
        assert.strictEqual(listOperationAuthorizers().length, authorizers + 2);
      } finally {
        await core.stop();
      }
    });
  }
}
