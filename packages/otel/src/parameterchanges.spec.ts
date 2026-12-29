import { suite, test, timeout } from "@webda/test";
import * as assert from "assert";
import { diag, trace } from "@opentelemetry/api";
import { installConfigurationFactories, useRequestTracer, useRouter } from "@webda/core";
import { changeParameters, getStartReads, WebdaApplicationTest } from "@webda/core/lib/test/index.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { OtelService, OtelServiceParameters } from "./otel.service.js";

const DISABLED = {
  loggerExporter: { enable: false },
  metricExporter: { type: "otlp", enable: false },
  traceExporter: { type: "console", enable: false, sampling: 0 }
};

@suite
class OtelParameterChangesTest extends WebdaApplicationTest {
  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: {},
      services: { Otel: { type: "Webda/OtelService", ...DISABLED, trustedTraceSources: ["10.0.0.0/8"] } }
    };
  }

  /** @override */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    installConfigurationFactories(OtelService, OtelServiceParameters);
    app.addModda("Webda/OtelService", OtelService as any);
  }

  /**
   * A parameter that a service reads when it starts is read in a `parameters.with()` callback, or is listed here: its
   * change is applied with a warning
   */
  @test
  whatIsOnlyReadAtTheStart() {
    assert.deepStrictEqual(getStartReads("Otel"), []);
  }

  @test
  async theTrustedSourcesFollowTheConfiguration() {
    const service = this.webda.getService<OtelService>("Otel");
    const { sdk } = service;
    assert.deepStrictEqual(
      [service.isTrustedSource("10.1.2.3"), service.isTrustedSource("192.168.1.1")],
      [true, false]
    );
    try {
      assert.deepStrictEqual(await changeParameters({ Otel: { trustedTraceSources: ["192.168.0.0/16"] } }), []);
      assert.deepStrictEqual(
        [service.isTrustedSource("10.1.2.3"), service.isTrustedSource("192.168.1.1")],
        [false, true]
      );
    } finally {
      await changeParameters({});
    }
    assert.strictEqual(service.isTrustedSource("10.1.2.3"), true);
    assert.strictEqual(service.sdk, sdk);
  }

  // Each SDK enables and disables the auto-instrumentations
  @test
  @timeout(60000)
  async theSdkFollowsTheConfiguration() {
    const service = this.webda.getService<OtelService>("Otel");
    const router: any = useRouter();
    const execute = router.execute;
    const state = () => ({
      name: (service.sdk as any)._resource.attributes["service.name"],
      sampler: String((service.sdk as any)._configuration.sampler),
      spans: (service.sdk as any)._configuration.spanProcessors.length,
      readers: (service.sdk as any)._meterProviderConfig.readers.length,
      logger: service.otelLogger !== undefined,
      patched: router.execute !== execute
    });
    const first = state();
    assert.deepStrictEqual(
      { ...first, sampler: undefined },
      { name: first.name, sampler: undefined, spans: 0, readers: 0, logger: false, patched: false }
    );
    assert.match(first.sampler, /TraceIdRatioBased\{0\}/);
    const former = { sdk: service.sdk!, tracer: service.requestTracer!, stopped: 0 };
    const shutdown = former.sdk.shutdown.bind(former.sdk);
    former.sdk.shutdown = () => {
      former.stopped++;
      return shutdown();
    };
    try {
      const changed = {
        name: "renamed",
        traceExporter: { type: "console", enable: true, sampling: 0.5 },
        metricExporter: { type: "console", enable: true },
        loggerExporter: { enable: true, type: "otlp", url: "http://localhost:4317" }
      };
      assert.deepStrictEqual(await changeParameters({ Otel: changed }), []);
      assert.notStrictEqual(service.sdk, former.sdk);
      assert.strictEqual(former.stopped, 1);
      assert.notStrictEqual(service.requestTracer, former.tracer);
      assert.strictEqual(useRequestTracer(), service.requestTracer);
      const second = state();
      assert.deepStrictEqual(
        { ...second, sampler: undefined },
        { name: "renamed", sampler: undefined, spans: 2, readers: 1, logger: true, patched: true }
      );
      assert.match(second.sampler, /TraceIdRatioBased\{0\.5\}/);
      // The providers of the new SDK are the registered ones
      assert.strictEqual((trace.getTracerProvider() as any).getDelegate(), (service.sdk as any)._tracerProvider);
      // Only the diagnostic level changes: the SDK is kept
      const { sdk } = service;
      const logs: string[] = [];
      const { log } = service;
      service.log = (level: any, ...args: any[]) => void logs.push(`${level} ${args.join(" ")}`);
      try {
        diag.debug("unheard");
        assert.deepStrictEqual(await changeParameters({ Otel: { ...changed, diagnostic: "DEBUG" } }), []);
        diag.debug("heard");
      } finally {
        service.log = log;
      }
      assert.deepStrictEqual(
        logs.filter(line => line.includes("heard")),
        ["DEBUG heard"]
      );
      assert.strictEqual(service.sdk, sdk);
    } finally {
      await changeParameters({});
    }
    assert.deepStrictEqual(state(), first);
  }
}
