import { suite, test } from "@webda/test";
import * as assert from "assert";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { WebdaError, registerSchema, useRouter, useService, validateOperationInput } from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { GRPC_FIXTURE_SERVICES, GrpcFixtureService, registerGrpcFixture } from "../test/fixture.js";
import { GrpcService } from "./grpcservice.service.js";

const protoFile = join(mkdtempSync(join(tmpdir(), "grpc-status-")), "app.proto");

/**
 * A refused call is answered whatever its message holds, over a real connection
 */
@suite
class GrpcStatusMessageTest extends WebdaApplicationTest {
  client: any;

  /** The message of the error every call fails with */
  message: string | undefined;

  /** @returns a server with the fixture */
  getTestConfiguration(): any {
    return {
      services: {
        ...GRPC_FIXTURE_SERVICES,
        HttpServer: { type: "Webda/HttpServer", port: 0, h2c: true },
        Grpc: { type: "Webda/GrpcService", protoFile, operations: ["Fixture.*"] }
      }
    };
  }

  /**
   * Declare the services
   * @param app - the application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GrpcFixtureService", GrpcFixtureService);
    app.addModda("Webda/HttpServer", HttpServer);
    app.addModda("Webda/GrpcService", GrpcService);
  }

  /** Start the server and connect a client */
  async beforeAll() {
    await super.beforeAll();
    registerGrpcFixture();
    const service = useService("Grpc" as any) as unknown as GrpcService;
    await service.build();
    service.loadDefinitions();
    useRouter().registerRequestFilter({
      checkRequest: async () => {
        if (this.message !== undefined) throw new WebdaError.BadRequest(this.message);
        return true;
      }
    });
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    if (!http.server.listening) await once(http.server, "listening");
    const pkg: any = grpc.loadPackageDefinition(protoLoader.loadSync(protoFile, { keepCase: true })).webda;
    this.client = new pkg.FixtureService(`127.0.0.1:${http.server.address().port}`, grpc.credentials.createInsecure());
  }

  /** Close the client */
  async afterAll() {
    this.client.close();
    await super.afterAll?.();
  }

  /**
   * Make a call that is refused
   * @param text - its input
   * @returns the error
   */
  refused(text: string = "hi"): Promise<any> {
    return new Promise((resolve, reject) =>
      this.client.Echo({ text }, { deadline: Date.now() + 3000 }, (err: Error) =>
        err ? resolve(err) : reject(new Error("The call is accepted"))
      )
    );
  }

  /** Half of a surrogate pair has no encoding */
  @test
  async loneSurrogatesAreReplaced() {
    for (const [message, received] of [
      ["Unknown \ud83d", "Unknown \ufffd"],
      ["\ude00 is unknown", "\ufffd is unknown"],
      ["Unknown \ud83d\ude00 50%", "Unknown \ud83d\ude00 50%"]
    ]) {
      this.message = message;
      const err = await this.refused();
      assert.deepStrictEqual([err.code, err.details], [grpc.status.INVALID_ARGUMENT, received]);
    }
  }

  /** The status is a header: clients refuse the ones that are too long */
  @test
  async longMessagesAreCut() {
    for (const char of ["a", "%", "\u20ac", "\ud83d\ude00"]) {
      this.message = `start ${char.repeat(100_000 / char.length)}`;
      const err = await this.refused();
      assert.strictEqual(err.code, grpc.status.INVALID_ARGUMENT, err.details.slice(0, 200));
      assert.match(err.details, /^start .+\.\.\.\(\d+ characters omitted\)\.\.\./u);
      assert.ok(!err.details.includes("\ufffd"));
      assert.ok(encodeURIComponent(err.details).length <= 4096);
    }
  }

  /** The names of an input are repeated in its validation errors */
  @test
  async longNamesAreCutBetweenCharacters() {
    registerSchema("status-message-test", { type: "object", additionalProperties: { type: "string" } });
    for (const before of ["", "a"]) {
      const input = { [before + "\ud83d\ude00".repeat(200)]: 1 };
      assert.throws(
        () => validateOperationInput("Status.Test", "status-message-test", input),
        (err: Error) => {
          this.message = err.message;
          return true;
        }
      );
      const err = await this.refused();
      assert.strictEqual(err.code, grpc.status.INVALID_ARGUMENT);
      // The client leaves the reserved characters encoded
      assert.strictEqual(decodeURIComponent(err.details), this.message);
      assert.match(this.message, /^Status\.Test InvalidInput: \/a?\p{Emoji}+\.\.\.\(\d+ characters omitted\)/u);
    }
  }
}
export { GrpcStatusMessageTest };
