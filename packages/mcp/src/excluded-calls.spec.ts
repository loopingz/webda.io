import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useService } from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { FIXTURE_SERVICES, McpFixtureService, McpFixtureTest, registerFixture } from "../test/fixture.js";
import { McpService } from "./mcpservice.service.js";

const calls: string[] = [];

/** The fixture as the service of an application: its operations are registered when it starts */
class Fixture extends McpFixtureService {
  /** @returns this */
  resolve(): this {
    super.resolve();
    registerFixture();
    return this;
  }

  /**
   * @param text - the text
   * @returns the text
   */
  echo(text: string) {
    calls.push("echo");
    return super.echo(text);
  }

  /**
   * @param slug - the key
   * @returns the thing
   */
  getThing(slug: string) {
    calls.push("getThing");
    return super.getThing(slug);
  }

  /**
   * @param query - the query
   * @returns the things
   */
  queryThings(query: string) {
    calls.push("queryThings");
    return super.queryThings(query);
  }
}

/** What `operations` excludes is neither a tool nor a resource */
@suite
class McpExcludedCallsTest extends McpFixtureTest {
  /** @returns the configuration */
  getTestConfiguration(): any {
    const Mcp = { type: "Webda/McpService", authenticator: "TestAuth" };
    return {
      services: {
        ...FIXTURE_SERVICES,
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        TestAuth: { type: "Webda/HeaderAuthenticator" },
        Reads: { ...Mcp, url: "/reads", operations: ["*", "!Fixture.Echo", "!Thing.Get"] },
        Lists: { ...Mcp, url: "/lists", operations: ["*", "!Things.Query"] }
      }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/McpFixtureService", Fixture);
    app.addModda("Webda/McpService", McpService);
    app.addModda("Webda/HttpServer", HttpServer);
  }

  @test
  async toolsAndResources() {
    const server = useService("HttpServer" as any) as any;
    await server.start("127.0.0.1", 0);
    /**
     * @param path - the path of the MCP service
     * @returns a connected client
     */
    const connect = async (path: string) => {
      const client = new Client({ name: "spec", version: "1.0.0" });
      const url = new URL(`http://127.0.0.1:${server.server.address().port}${path}`);
      await client.connect(new StreamableHTTPClientTransport(url));
      return client;
    };
    const reads = await connect("/reads");
    const lists = await connect("/lists");
    try {
      const names = (await reads.listTools()).tools.map(tool => tool.name);
      assert.ok(names.includes("Things.Query"));
      assert.ok(!names.includes("Fixture.Echo") && !names.includes("Thing.Get"));
      await assert.rejects(reads.callTool({ name: "Fixture.Echo", arguments: { text: "hi" } }), /Unknown tool/i);
      await assert.rejects(reads.callTool({ name: "Thing.Get", arguments: { slug: "alpha" } }), /Unknown tool/i);
      await assert.rejects(reads.readResource({ uri: "webda://Thing/alpha" }), /not found/i);
      assert.deepStrictEqual((await reads.listResourceTemplates()).resourceTemplates, []);
      await assert.rejects(lists.callTool({ name: "Things.Query", arguments: { query: "" } }), /Unknown tool/i);
      assert.deepStrictEqual((await lists.listResources()).resources, []);
      assert.deepStrictEqual(calls, []);
      await lists.readResource({ uri: "webda://Thing/alpha" });
      await lists.callTool({ name: "Fixture.Echo", arguments: { text: "hi" } });
      await reads.callTool({ name: "Things.Query", arguments: { query: "" } });
      assert.deepStrictEqual(calls, ["getThing", "echo", "queryThings"]);
    } finally {
      await reads.close();
      await lists.close();
      await server.stop();
    }
  }
}
