import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import {
  OperationContext,
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  useCoreEvents,
  useService,
  type OperationAuthorizer
} from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { FIXTURE_SERVICES, McpFixtureTest, registerFixture } from "../test/fixture.js";
import { McpService } from "./mcpservice.service.js";

@suite
class McpAuthorizationOrderTest extends McpFixtureTest {
  /** @returns the configuration */
  getTestConfiguration(): any {
    return {
      services: {
        ...FIXTURE_SERVICES,
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        TestAuth: { type: "Webda/HeaderAuthenticator" },
        Mcp: { type: "Webda/McpService", authenticator: "TestAuth" }
      }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/McpService", McpService);
    app.addModda("Webda/HttpServer", HttpServer);
  }

  @test
  async refusesToolsAndResourcesBeforeTheInput() {
    registerFixture();
    const server = useService("HttpServer" as any) as any;
    await server.start("127.0.0.1", 0);
    for (let i = 0; i < 500 && !server.server?.listening; i++) await new Promise(r => setTimeout(r, 10));
    const url = new URL(`http://127.0.0.1:${server.server.address().port}/mcp`);
    const client = new Client({ name: "spec", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(url));
    const answer = (call: Promise<any>) =>
      call.then(
        result => JSON.stringify(result),
        err => `${err.code} ${err.message}`
      );
    const echo = (args: any) => answer(client.callTool({ name: "Fixture.Echo", arguments: args }));
    const { resources } = await client.listResources();
    const read = vi.spyOn(OperationContext.prototype, "getInput");
    const callers = new Set<string>();
    const caller = (context: any) => `${context.getTransport()} ${context.getHttpContext()?.getClientIp()}`;
    const authorizer: OperationAuthorizer = async context => {
      callers.add(caller(context));
      return "no";
    };
    const refused: string[] = [];
    const failures: string[] = [];
    let off = () => {};
    try {
      assert.match(await echo({ text: "hi" }), /hi/);
      assert.match(await echo({}), /InvalidInput/);
      assert.ok(read.mock.calls.length > 0);
      registerOperationAuthorizer(authorizer);
      const stops = [
        useCoreEvents("Webda.OperationRefused", ({ operationId, error, context }) => {
          callers.add(caller(context));
          refused.push(operationId);
          failures.push(`refused ${(error as any)?.getResponseCode()}`);
        }),
        useCoreEvents("Webda.OperationFailure", ({ operationId, error, context }) => {
          callers.add(caller(context));
          failures.push(`${operationId} ${(error as any).getResponseCode()}`);
        })
      ];
      off = () => stops.forEach(stop => stop());
      read.mockClear();
      const refusals = new Set([
        await echo({ text: "hi" }),
        await echo({}),
        await echo({ text: "<i>".repeat(100_000) })
      ]);
      assert.strictEqual(refusals.size, 1, [...refusals].join("\n"));
      assert.doesNotMatch([...refusals][0], /InvalidInput/);
      assert.deepStrictEqual(refused, ["Fixture.Echo", "Fixture.Echo", "Fixture.Echo"], "each one is reported once");
      // As a call refused on another transport: the audit records the failure
      assert.deepStrictEqual(failures.slice(0, 2), ["refused 403", "Fixture.Echo 403"]);
      assert.strictEqual(failures.length, 6);
      // The probe and the report of the refusal have the transport and the address of the call
      assert.deepStrictEqual([...callers], ["mcp 127.0.0.1"]);
      assert.doesNotMatch(await answer(client.readResource({ uri: resources[0].uri })), /First/);
      assert.strictEqual(read.mock.calls.length, 0, "no input was read");
    } finally {
      off();
      unregisterOperationAuthorizer(authorizer);
      read.mockRestore();
      await client.close();
    }
  }
}
