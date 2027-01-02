import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { Server } from "node:http";
import { useLog } from "@webda/workout";

const handlers: Record<string, (evt: any) => any> = {};
const logs: any[][] = [];

vi.mock("./introspection.js", () => ({
  getModels: () => [],
  getModel: () => undefined,
  getServices: () => [
    {
      name: "database",
      type: "Store",
      configuration: { password: "hunter2", table: "users" },
      schema: { properties: { password: { type: "string" } } }
    }
  ],
  getOperations: () => [],
  getRoutes: () => [],
  getConfig: () => ({
    parameters: { apiUrl: "https://api.example.com" },
    services: {
      database: { type: "Store", password: "hunter2", url: "postgres://app:DBPASSWORD@db.local/app" },
      oauth: { client_secret: "OAUTHSECRET", clientId: "public-id" }
    }
  }),
  getAppInfo: () => ({ name: "test-app" })
}));

vi.mock("@webda/core", async importOriginal => ({
  WebdaError: (await importOriginal<typeof import("@webda/core")>()).WebdaError,
  Service: class {
    followers: ((params: any) => void)[] = [];
    values: any;
    constructor() {
      this.parameters = {};
    }
    get parameters() {
      return this.values;
    }
    /** The callbacks given to `with()` run again, as when the configuration changes */
    set parameters(values: any) {
      this.values =
        values &&
        Object.defineProperty(values, "with", {
          configurable: true,
          value: (callback: (params: any) => void) => {
            this.followers.push(callback);
            callback(values);
          }
        });
      this.followers.forEach(callback => callback(values ?? {}));
    }
    log(...args: any[]) {
      logs.push(args);
    }
    resolve() {
      return this;
    }
    init() {
      return this;
    }
    async stop() {}
  },
  ServiceParameters: class {},
  useDynamicService: () => undefined,
  useCoreEvents: (name: string, callback: (evt: any) => any) => {
    handlers[name] = callback;
    return () => {
      delete handlers[name];
    };
  },
  useRouter: () => ({ completeOpenAPI: () => {} }),
  useApplication: () => ({ getWebdaVersion: () => "4.0.0-test" }),
  Command: () => () => {}
}));

vi.mock("./tui/tui.js", () => ({
  DebugTui: class {
    async start() {}
    stop() {}
  }
}));

const { DebugService } = await import("./debugservice.service.js");

/**
 * A finished request holding credentials wherever a request can hold them
 * @param error - error thrown by the operation
 * @returns the context of the request
 */
function requestContext(error?: Error): any {
  const extensions: any = { error };
  return {
    statusCode: 200,
    setExtension: (key: string, value: any) => (extensions[key] = value),
    getExtension: (key: string) => extensions[key],
    getHttpContext: () => ({
      getMethod: () => "POST",
      getUrl: () => "/auth/email?token=URLTOKEN&page=2",
      getHeaders: () => ({
        "content-type": "application/json",
        authorization: "Bearer HEADERSECRET",
        "x-auth-token": "CUSTOMHEADERSECRET",
        accept: "application/json"
      }),
      getRawBody: async () =>
        Buffer.from(JSON.stringify({ login: "bob", password: "hunter2", profile: { pin: 1234 } })),
      getUniqueHeader: () => "application/json"
    }),
    getResponseHeaders: () => ({
      "content-type": "application/x-www-form-urlencoded",
      "set-cookie": "webda=COOKIESECRET",
      location: "https://app.example.com/cb?state=1&session_id=SESSIONSECRET",
      vary: ["Origin", "Accept"]
    }),
    getResponseBody: () => "access_token=ISSUEDTOKEN&expires_in=3600"
  };
}

/**
 * Send a request through the events the debug service listens to
 * @param context - the context of the request
 */
async function send(context: any) {
  handlers["Webda.Request"]?.({ context });
  await handlers["Webda.Result"]?.({ context });
}

@suite
class DebugServiceRedactionTest {
  service: InstanceType<typeof DebugService>;

  async afterEach() {
    delete process.env.NODE_ENV;
    await this.service?.stop();
    logs.length = 0;
  }

  /**
   * Call the API of the debug server
   * @param path - the path to get
   * @returns the body
   */
  async api(path: string): Promise<string> {
    const port = ((this.service as any).server as Server).address().port;
    const res = await fetch(`http://localhost:${port}${path}`, {
      headers: { Authorization: `Bearer ${this.service.getToken()}` }
    });
    assert.strictEqual(res.status, 200);
    return res.text();
  }

  @test
  async nothingIsCapturedUntilTheDebugServerStarts() {
    this.service = new DebugService();
    this.service.resolve();
    await send(requestContext());
    assert.strictEqual((this.service as any).requestLog.getEntries().length, 0);
    assert.deepStrictEqual(Object.keys(handlers), []);

    await this.service.startDebugServer(0);
    await send(requestContext());
    assert.strictEqual((this.service as any).requestLog.getEntries().length, 1);
    // Starting twice does not capture twice
    (this.service as any).subscribeToEvents();
    assert.strictEqual((this.service as any).unsubscribers.length, 5);
  }

  @test
  async capturedRequestsHoldNoCredential() {
    this.service = new DebugService();
    this.service.resolve();
    await this.service.startDebugServer(0);
    await send(requestContext(new Error("Cannot reach postgres://app:DBPASSWORD@db.local/app")));
    const list = await this.api("/api/requests");
    const id = JSON.parse(list)[0].id;
    const detail = await this.api(`/api/requests/${id}`);
    assert.ok(!/SECRET|URLTOKEN|hunter2|1234|ISSUEDTOKEN|DBPASSWORD/.test(list + detail), list + detail);
    const entry = JSON.parse(detail);
    assert.strictEqual(entry.url, "/auth/email?token=[REDACTED:secret]&page=2");
    assert.strictEqual(entry.requestHeaders.accept, "application/json");
    assert.deepStrictEqual(JSON.parse(entry.requestBody.content), {
      login: "bob",
      password: "[REDACTED:secret]",
      profile: { pin: "[REDACTED:secret]" }
    });
    assert.strictEqual(entry.responseBody.content, "access_token=[REDACTED:secret]&expires_in=3600");
    assert.strictEqual(
      entry.responseHeaders.location,
      "https://app.example.com/cb?state=1&session_id=[REDACTED:secret]"
    );
    assert.strictEqual(entry.responseHeaders.vary, "Origin, Accept");
    assert.strictEqual(entry.error.message, "Cannot reach postgres://app:[REDACTED:credential]@db.local/app");
    assert.ok(entry.error.stack.includes("[REDACTED:credential]"));
  }

  @test
  async bodiesAreKeptUpToTheConfiguredLimit() {
    this.service = new DebugService();
    this.service.resolve();
    await this.service.startDebugServer(0);
    const text = `password=hunter2&data=${"a".repeat(40000)}`;
    const items = Array.from({ length: 1500 }, (_, i) => ({ id: i, token: "hunter2" }));
    let deep: any = { password: "hunter2" };
    for (let i = 0; i < 30; i++) {
      deep = { deep };
    }
    for (const [body, type] of [
      [text, "text/plain"],
      [JSON.stringify(items), "application/json"],
      [JSON.stringify(deep), "application/json"]
    ]) {
      const context = requestContext();
      context.getResponseBody = () => body;
      context.getResponseHeaders = () => ({ "content-type": type });
      await send(context);
    }
    const [asText, asItems, asDeep] = (this.service as any).requestLog
      .getEntries()
      .map((entry: any) => entry.responseBody.content);
    assert.strictEqual(asText, `password=[REDACTED:secret]&data=${"a".repeat(40000)}`);
    const kept = JSON.parse(asItems);
    assert.strictEqual(kept.length, 1500);
    assert.deepStrictEqual(kept[1499], { id: 1499, token: "[REDACTED:secret]" });
    assert.strictEqual(asDeep, JSON.stringify(deep).replace("hunter2", "[REDACTED:secret]"));
  }

  @test
  async configurationIsServedWithoutItsSecrets() {
    this.service = new DebugService();
    this.service.resolve();
    await this.service.startDebugServer(0);
    const config = JSON.parse(await this.api("/api/config"));
    assert.deepStrictEqual(config, {
      parameters: { apiUrl: "https://api.example.com" },
      services: {
        database: {
          type: "Store",
          password: "[REDACTED:secret]",
          url: "postgres://app:[REDACTED:credential]@db.local/app"
        },
        oauth: { client_secret: "[REDACTED:secret]", clientId: "public-id" }
      }
    });
  }

  @test
  async servicesAreServedWithoutTheSecretsOfTheirConfiguration() {
    this.service = new DebugService();
    (this.service as any).parameters = { redaction: { keys: ["table"] } };
    this.service.resolve();
    await this.service.startDebugServer(0);
    assert.deepStrictEqual(JSON.parse(await this.api("/api/services")), [
      {
        name: "database",
        type: "Store",
        configuration: { password: "[REDACTED:secret]", table: "[REDACTED:secret]" },
        schema: { properties: { password: { type: "string" } } }
      }
    ]);
    // A change of the redaction applies to the next answer
    (this.service as any).parameters = {};
    assert.notStrictEqual(JSON.parse(await this.api("/api/services"))[0].configuration.table, "[REDACTED:secret]");
  }

  @test
  async capturedLogsHoldNoCredential() {
    this.service = new DebugService();
    this.service.resolve();
    await this.service.startDebugServer(0);
    useLog("INFO", "login", { user: "bob", password: "hunter2" }, "card 4111 1111 1111 1111");
    const logs = await this.api("/api/logs");
    assert.ok(logs.includes("login") && logs.includes("[REDACTED:secret]") && logs.includes("[REDACTED:card]"), logs);
    assert.ok(!/hunter2|4111/.test(logs), logs);
  }

  @test
  async refusesToStartInProductionWithoutOptIn() {
    process.env.NODE_ENV = "production";
    this.service = new DebugService();
    this.service.resolve();
    await assert.rejects(this.service.startDebugServer(0), /NODE_ENV=production.*allowInProduction/s);
    assert.strictEqual((this.service as any).server, undefined);
    assert.deepStrictEqual(Object.keys(handlers), []);

    (this.service as any).parameters = { allowInProduction: true };
    await this.service.startDebugServer(0);
    assert.ok(
      logs.some(([level, message]) => level === "ERROR" && /production/i.test(message)),
      JSON.stringify(logs)
    );
    await send(requestContext());
    assert.strictEqual((this.service as any).requestLog.getEntries().length, 1);
  }
}
