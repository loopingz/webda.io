import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoreModel, Restrict, useService } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { GrpcService } from "./grpcservice.service.js";

const protoFile = join(mkdtempSync(join(tmpdir(), "grpc-restrict-")), "app.proto");

/** Everyone may do anything: only `@Restrict` stands between a client and the objects */
class Open extends CoreModel {
  static canAct(): boolean {
    return true;
  }
  async archive() {}
}
class City extends Open {}
@Restrict
class Vault extends Open {}
@Restrict("create", "delete", "archive")
class Order extends Open {}

/** `@Restrict` on the generated proto and the methods it maps, built from the operations of the domain */
@suite
class GrpcRestrictTest extends WebdaApplicationTest {
  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: { DomainService: { type: "Webda/DomainService" }, Grpc: { type: "Webda/GrpcService", protoFile } }
    };
  }

  /**
   * Register the models of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GrpcService", GrpcService);
    for (const [name, model] of Object.entries({ City, Vault, Order })) {
      const schema: any = { type: "object", properties: { uuid: { type: "string" }, name: { type: "string" } } };
      app.addModel(`WebdaDemo/${name}`, model, {
        Identifier: `WebdaDemo/${name}`,
        Ancestors: [],
        Subclasses: [],
        Relations: {},
        PrimaryKey: ["uuid"],
        Events: [],
        Schemas: { Input: schema, Output: schema },
        Actions: { archive: {} },
        ActionsAccess: true,
        Import: "",
        Plural: name === "City" ? "Cities" : `${name}s`,
        Reflection: {}
      } as any);
    }
  }

  @test
  async protoAndMethods() {
    const service = useService("Grpc" as any) as unknown as GrpcService;
    await service.build();
    const proto = readFileSync(protoFile, "utf-8");
    assert.match(proto, /message City\b/);
    assert.ok(!proto.includes("Vault"), "neither the methods nor the messages");
    service.loadDefinitions();
    const operations = [...(service as any).rpcToOperation.values()].map((op: any) => op.id ?? op).sort();
    assert.ok(operations.includes("City.Create"));
    assert.deepStrictEqual(
      operations.filter((id: string) => /^(Orders?|Vaults?)\./.test(id)),
      ["Order.Get", "Order.Patch", "Order.Update", "Orders.Query"]
    );
  }
}
