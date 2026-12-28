import { DiagLogLevel, diag } from "@opentelemetry/api";
import { suite, test, timeout } from "@webda/test";
import { HttpContext, Service, ServiceParameters, WebContext, useApplication, useCore, useRouter } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { WorkerOutput } from "@webda/workout";
import * as assert from "node:assert";
import { OtelLogger, OtelService, OtelServiceParameters } from "./otel.service.js";

class FakeService extends Service {
  myRecursiveMethod(i: number = 0) {
    if (i > 3) {
      return 3;
    }
    return this.myRecursiveMethod(i + 1);
  }

  async myAsyncMethod() {
    return "async";
  }

  myFaultyMethod() {
    throw new Error("Fake");
  }

  myFaultyStringMethod() {
    throw "StringFake";
  }

  get throwingSetter() {
    return () => {};
  }

  set throwingSetter(_v: any) {
    throw new Error("read-only setter");
  }
}

@suite
class OtelTest extends WebdaApplicationTest {
  /**
   * Create, register and resolve an OtelService
   * @param params - the service parameters
   * @returns the service
   */
  createOtel(params: any = {}): OtelService {
    return this.registerService(
      new OtelService(
        "otel",
        new OtelServiceParameters().load({
          loggerExporter: { enable: false },
          metricExporter: { type: "otlp", enable: false },
          ...params
        })
      )
    ).resolve();
  }

  // Shutting down the auto-instrumentations takes several seconds
  @test
  @timeout(30000)
  async test() {
    const fake = this.registerService(new FakeService("fake", new ServiceParameters().load({}))).resolve();
    const original = fake.myRecursiveMethod;
    // A service that could not be created is undefined
    (useCore().getServices() as any).broken = undefined;
    const service = this.createOtel({ traceExporter: { type: "console", enable: true, sampling: 1 } });
    assert.notStrictEqual(fake.myRecursiveMethod, original);

    assert.strictEqual(fake.myRecursiveMethod(), 3);
    assert.strictEqual(await fake.myAsyncMethod(), "async");
    assert.throws(() => fake.myFaultyMethod(), /Fake/);
    assert.throws(() => fake.myFaultyStringMethod(), /StringFake/);

    // Request span, executed twice to cover the sampling
    for (let i = 0; i < 2; i++) {
      const ctx = new WebContext(new HttpContext("test.webda.io", "GET", "/otel"));
      await useRouter()
        .execute(ctx)
        .catch(() => {});
      assert.ok(ctx.getExtension("otel"));
    }

    // Patching twice should not double wrap
    const patched = fake.myRecursiveMethod;
    service.patch();
    assert.strictEqual(fake.myRecursiveMethod, patched);
    // Only methods are wrapped
    const target = { value: 1 };
    // @ts-ignore protected
    service._wrap(target, "value", () => () => 2);
    assert.strictEqual(target.value, 1);

    service.getParameters().traceExporter.enable = false;
    service.updatePatch();
    assert.strictEqual(fake.myRecursiveMethod, original);
    service.unpatch();
    service.getParameters().traceExporter.enable = true;
    service.updatePatch();
    assert.notStrictEqual(fake.myRecursiveMethod, original);
    // Ensure to be able to stop
    await service.stop();
    assert.strictEqual(fake.myRecursiveMethod, original);
  }

  @test
  async exporters() {
    const service = new OtelService("otel", new OtelServiceParameters().load({}));
    assert.ok(service.getTraceExporter());
    service.getParameters().traceExporter.type = "console";
    assert.ok(service.getTraceExporter());
    service.getParameters().traceExporter.enable = false;
    assert.strictEqual(service.getTraceExporter(), undefined);
  }

  @test
  @timeout(30000)
  async disabledExportersDoNotFallBackToEnvironment() {
    const service = this.createOtel({ traceExporter: { type: "otlp", enable: false } });
    // @ts-ignore protected
    assert.deepStrictEqual(service.getMetricReaders(), []);
    // @ts-ignore protected
    assert.deepStrictEqual(service.getLogRecordProcessors(), []);
    // @ts-ignore private configuration of the SDK
    assert.deepStrictEqual(service.sdk["_meterProviderConfig"].readers, []);
    // @ts-ignore private configuration of the SDK
    assert.deepStrictEqual(service.sdk["_loggerProviderConfig"].logRecordProcessors, []);
    await service.stop();
  }

  @test
  @timeout(30000)
  async instrumentationsConfiguration() {
    const service = this.createOtel({ traceExporter: { type: "otlp", enable: false } });
    const names = service.instrumentations!.map(i => i.instrumentationName);
    // The Lambda server starts the root span itself, after checking the incoming context
    assert.ok(!names.includes("@opentelemetry/instrumentation-aws-lambda"), names.join(", "));
    const http = service.instrumentations!.find(i => i.instrumentationName === "@opentelemetry/instrumentation-http");
    assert.ok(http);
    // Incoming requests are traced by Webda, outgoing ones by the instrumentation
    assert.strictEqual((http.getConfig() as any).disableIncomingRequestInstrumentation, true);
    assert.strictEqual((http.getConfig() as any).disableOutgoingRequestInstrumentation, undefined);
    await service.stop();
  }

  @test
  async withLogger() {
    const service = this.createOtel({
      loggerExporter: { enable: true, type: "otlp", url: "http://localhost:4317" },
      traceExporter: { type: "otlp", enable: false }
    });
    assert.ok(service.otelLogger);
    assert.strictEqual(service.stubs, undefined);
    await service.stop();
  }

  @test
  async otelLogger() {
    const out = useApplication().getWorkerOutput();
    const records = [];
    const logger = new OtelLogger(<any>{ emit: r => records.push(r) }, out);
    out.log("INFO", "test", "message");
    out.startProgress("p", 10, "progress");
    logger.close();
    assert.ok(records.some(r => r.severityText === "INFO" && r.body === "test message"));
    assert.ok(records.every(r => r.severityText !== undefined));
  }

  @test
  async exportedLogsHoldNoCredential() {
    class Account {
      password = "CANARY";
    }
    class Talkative {
      #token = "CANARY123";
      toString() {
        return `Bearer ${this.#token}`;
      }
    }
    const out = new WorkerOutput();
    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] });
    const logger = new OtelLogger(provider.getLogger("webda"), out);
    try {
      out.log("INFO", "card 4111 1111 1111 1111 12/27", "ssn 123-45-6789", "password: CANARY", undefined, 12n);
      out.log("WARN", new Account(), new Talkative(), Object.create(null), new Error("token=CANARY"));
      out.log("ERROR", new Request("http://localhost/?code=CANARY", { headers: { "x-api-key": "CANARY" } }));
      await provider.forceFlush();
      const records = exporter.getFinishedLogRecords();
      assert.deepStrictEqual(
        records.map(r => r.severityText),
        ["INFO", "WARN", "ERROR"]
      );
      const text = JSON.stringify(records.map(r => [r.body, r.attributes]));
      assert.doesNotMatch(text, /CANARY|4111|6789/);
      assert.match(text, /REDACTED:card.*REDACTED:ssn.*REDACTED:secret.*REDACTED:credential.*REDACTED:secret/);
    } finally {
      logger.close();
      await provider.shutdown();
    }
  }

  @test
  async getDiagLevel() {
    const service = new OtelService("otel", new OtelServiceParameters().load({ diagnostic: "ALL" }));
    assert.strictEqual(service.getDiagLevel(), DiagLogLevel.ALL);
    const levels = {
      NONE: DiagLogLevel.NONE,
      ERROR: DiagLogLevel.ERROR,
      INFO: DiagLogLevel.INFO,
      TRACE: DiagLogLevel.VERBOSE,
      WARN: DiagLogLevel.WARN,
      DEBUG: DiagLogLevel.DEBUG
    };
    for (const [level, expected] of Object.entries(levels)) {
      service.getParameters().diagnostic = <any>level;
      assert.strictEqual(service.getDiagLevel(), expected);
    }
  }

  @test
  async diagnostic() {
    const service = this.createOtel({ diagnostic: "ALL", traceExporter: { type: "otlp", enable: false } });
    diag.verbose("test");
    diag.debug("test");
    diag.error("test");
    diag.warn("test");
    diag.info("test");
    diag.disable();
    await service.stop();
  }

  @test
  async webTracingEmailValidation() {
    const service = new OtelService(
      "otel",
      new OtelServiceParameters().load({
        webTracing: { allowedEmails: [".*@webda\\.io"] }
      })
    );
    const makeCtx = (email?: string) =>
      ({
        getCurrentUserId: () => "u1",
        getCurrentUser: async () => (email !== undefined ? { getEmail: () => email } : undefined)
      }) as any;
    assert.strictEqual(await (service as any).canEnableWebTracing(makeCtx(undefined)), false);
    assert.strictEqual(await (service as any).canEnableWebTracing(makeCtx("a".repeat(321) + "@webda.io")), false);
    assert.strictEqual(await (service as any).canEnableWebTracing(makeCtx("user@webda.io")), true);
  }
}

@suite
class OtelParametersTest {
  @test
  partialTraceConfigurationReceivesSamplingDefault() {
    for (const sampling of [undefined, null]) {
      const params = new OtelServiceParameters().load({ traceExporter: { type: "console", enable: false, sampling } });
      assert.strictEqual(params.traceExporter.sampling, 0.01);
      assert.strictEqual(params.traceExporter.type, "console");
      assert.strictEqual(params.traceExporter.enable, false);
    }
  }

  @test
  explicitSamplingIsPreserved() {
    for (const sampling of [0, 0.5, 1]) {
      const params = new OtelServiceParameters().load({ traceExporter: { type: "console", sampling } });
      assert.strictEqual(params.traceExporter.sampling, sampling);
    }
  }
}
