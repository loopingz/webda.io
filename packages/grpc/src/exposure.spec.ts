import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { Operation, Service, useService } from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { GrpcService } from "./grpcservice.service.js";

const directory = mkdtempSync(join(tmpdir(), "grpc-exposure-"));
const generatedFile = join(directory, "generated.proto");
const writtenFile = join(directory, "written.proto");

/** Operations called, in order */
const calls: string[] = [];

/** A served operation, and those kept out of gRPC */
class TasksService extends Service {
  /** An operation every transport serves */
  @Operation()
  async open(): Promise<void> {
    calls.push("open");
  }

  /** An operation no transport serves */
  @Operation({ hidden: true })
  async internal(): Promise<void> {
    calls.push("internal");
  }

  /** An operation the other transports serve */
  @Operation({ grpc: false })
  async restOnly(): Promise<void> {
    calls.push("restOnly");
  }
}

/** What the proto file names does not decide what is served: the operations do */
@suite
class GrpcExposureTest extends WebdaApplicationTest {
  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        Tasks: { type: "Webda/TasksService" },
        HttpServer: { type: "Webda/HttpServer", port: 0, h2c: true },
        Grpc: { type: "Webda/GrpcService", protoFile: writtenFile }
      }
    };
  }

  /**
   * Register the services, and write a proto file that names every operation
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/TasksService", TasksService);
    app.addModda("Webda/HttpServer", HttpServer);
    app.addModda("Webda/GrpcService", GrpcService);
    writeFileSync(
      writtenFile,
      `syntax = "proto3";
package webda;
message Nothing {}
service TasksService {
  rpc Open(Nothing) returns (Nothing);
  rpc Internal(Nothing) returns (Nothing);
  rpc RestOnly(Nothing) returns (Nothing);
  rpc Unknown(Nothing) returns (Nothing);
}
`
    );
  }

  @test
  async theGeneratedFileOnlyHasTheServedOperations() {
    const service = new GrpcService("Generator", GrpcService.createConfiguration({ protoFile: generatedFile }));
    await service.build();
    const methods = [...readFileSync(generatedFile, "utf-8").matchAll(/rpc (\w+)\(/g)].map(match => match[1]);
    assert.ok(methods.includes("Open"));
    assert.ok(!methods.includes("Internal"));
    assert.ok(!methods.includes("RestOnly"));
  }

  @test
  async anExcludedOperationIsAnUnknownMethodWhateverTheFileNames() {
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    const pkg: any = grpc.loadPackageDefinition(protoLoader.loadSync(writtenFile)).webda;
    const client = new pkg.TasksService(`127.0.0.1:${http.server.address().port}`, grpc.credentials.createInsecure());
    /**
     * Call a method
     * @param method - its name
     * @returns the error of the call, undefined when it succeeds
     */
    const call = (method: string) =>
      new Promise<{ code: number; details: string } | undefined>(resolve =>
        client[method]({}, (err: grpc.ServiceError | null) =>
          resolve(err ? { code: err.code, details: err.details } : undefined)
        )
      );
    calls.length = 0;
    try {
      assert.strictEqual(await call("Open"), undefined);
      // As a method the application does not have
      const unknown = await call("Unknown");
      assert.ok(unknown);
      assert.deepStrictEqual(await call("Internal"), unknown);
      assert.deepStrictEqual(await call("RestOnly"), unknown);
      assert.deepStrictEqual(calls, ["open"]);
    } finally {
      client.close();
    }
  }
}
