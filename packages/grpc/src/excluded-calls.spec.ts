import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdtempSync } from "node:fs";
import { connect } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useService } from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { vi } from "vitest";
import { fixtureState, GRPC_FIXTURE_SERVICES, GrpcFixtureService, registerGrpcFixture } from "../test/fixture.js";
import { GrpcStatus } from "./grpc-stream.js";
import { GrpcService } from "./grpcservice.service.js";

const protoFile = join(mkdtempSync(join(tmpdir(), "webda-grpc-excluded-")), "app.proto");

/** The fixture as the service of an application: its operations are registered when it starts */
class Fixture extends GrpcFixtureService {
  /** @returns this */
  resolve(): this {
    super.resolve();
    registerGrpcFixture();
    return this;
  }
}

/** What `operations` excludes has no RPC, even in a .proto file that still names it */
@suite
class GrpcExcludedCallsTest extends WebdaApplicationTest {
  /** @returns the configuration */
  getTestConfiguration(): any {
    const operations = ["*", "!Fixture.Echo", "!Fixture.Ticks", "!Fixture.Sum", "!Fixture.Connect"];
    return {
      services: {
        ...GRPC_FIXTURE_SERVICES,
        HttpServer: { type: "Webda/HttpServer", port: 0, h2c: true },
        Grpc: { type: "Webda/GrpcService", protoFile, operations }
      }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GrpcFixtureService", Fixture);
    app.addModda("Webda/HttpServer", HttpServer);
    app.addModda("Webda/GrpcService", GrpcService);
  }

  @test
  async everyStreamingMode() {
    const service = useService("Grpc" as any) as unknown as GrpcService;
    const server = useService("HttpServer" as any) as any;
    await server.start("127.0.0.1", 0);
    const spies = ["ticks", "sum", "connect"].map(method =>
      vi.spyOn(useService("Fixture" as any) as any, method as any)
    );
    const session = connect(`http://127.0.0.1:${server.server.address().port}`);
    /**
     * @param method - the RPC
     * @returns the status of the call
     */
    const call = (method: string) =>
      new Promise<number>(resolve => {
        const request = session.request({
          ":method": "POST",
          ":path": `/webda.FixtureService/${method}`,
          "content-type": "application/grpc"
        });
        const found = (headers: any) => headers["grpc-status"] !== undefined && resolve(Number(headers["grpc-status"]));
        request.on("error", () => {});
        request.on("response", found);
        request.on("trailers", found);
        request.resume();
        // One message, whose first field is "hi"
        request.end(Buffer.from([0, 0, 0, 0, 4, 0x0a, 2, 0x68, 0x69]));
      });
    // The .proto file names every operation, as one generated before the exclusions
    const { operations } = service.getParameters();
    try {
      service.getParameters().operations = ["*"];
      await service.build();
      service.getParameters().operations = operations;
      service.loadDefinitions();
      fixtureState.echoCalls = 0;
      for (const method of ["Echo", "Ticks", "Sum", "Connect"]) {
        assert.strictEqual(await call(method), GrpcStatus.UNIMPLEMENTED, method);
      }
      assert.strictEqual(fixtureState.echoCalls, 0);
      spies.forEach(spy => assert.strictEqual(spy.mock.calls.length, 0));
      assert.strictEqual(await call("Abort"), GrpcStatus.CANCELLED);
      service.getParameters().operations = ["*"];
      service.loadDefinitions();
      assert.strictEqual(await call("Echo"), GrpcStatus.OK);
      assert.strictEqual(fixtureState.echoCalls, 1);
    } finally {
      session.destroy();
      await server.stop();
    }
  }
}
