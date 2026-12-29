import { suite, test } from "@webda/test";
import * as assert from "assert";
import axios from "axios";
import { PassThrough } from "node:stream";
import { WebdaApplicationTest } from "../test/application.js";
import { HttpContext } from "../contexts/httpcontext.js";
import { UnpackedConfiguration } from "../application/iconfiguration.js";
import { WebdaInternalTest } from "../test/internal.js";
import { changeParameters, getStartReads } from "../test/parameterchanges.js";
import { emitCoreEvent } from "../events/events.js";
import { useRouter } from "../rest/hooks.js";
import { register } from "prom-client";
import { WebContext } from "../contexts/webcontext.js";
import { runWithContext } from "../contexts/execution.js";
import { getRequestLabels, PrometheusParameters, PrometheusService } from "./prometheus.service.js";
import * as WebdaError from "../errors/errors.js";

/**
 * Serve one request the way the HTTP server does: `Webda.Request`, the router, `Webda.Result`
 * @param method - the request method
 * @param url - the request URL
 * @param prepare - called with the context before the result is reported
 * @returns the context
 */
async function serve(method: any, url: string, prepare?: (ctx: WebContext) => void): Promise<WebContext> {
  const ctx = new WebContext(new HttpContext("localhost", method, url));
  await emitCoreEvent("Webda.Request", { context: ctx });
  try {
    await runWithContext(ctx, () => useRouter().execute(ctx));
  } catch (err) {
    ctx.statusCode = err.getResponseCode?.() || 500;
  }
  prepare?.(ctx);
  await emitCoreEvent("Webda.Result", { context: ctx });
  return ctx;
}

/**
 * Ask the application route for the metrics
 * @param service - the Prometheus service
 * @param clientIp - the client address
 * @param headers - the request headers
 * @returns the metrics
 */
async function scrape(service: PrometheusService, clientIp?: string, headers: any = {}): Promise<string> {
  const ctx = new WebContext(new HttpContext("localhost", "GET", "/metrics", "http", 80, headers));
  if (clientIp) {
    ctx.getHttpContext().setClientIp(clientIp);
  }
  await service.serveMetrics(ctx);
  return ctx.getOutput();
}

@suite
class PrometheusTest extends WebdaApplicationTest {
  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      parameters: {
        ignoreBeans: true
      },
      services: {
        PrometheusService: {
          portNumber: 9090,
          includeNodeMetrics: false,
          includeRequestMetrics: false
        }
      }
    };
  }

  @test
  async sideServe() {
    try {
      // Should be listen on 9090 now
      const res = await axios.get("http://localhost:9090/metrics");
      assert.ok(res.data.includes("webda_registry_operations_total"));
      await assert.rejects(() => axios.get("http://localhost:9090/metrics2"), /Request failed with status code 404/);
    } finally {
      //service.http?.close();
    }
  }
}

@suite
class EmbeddedPrometheusTest extends WebdaInternalTest {
  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      services: {
        PrometheusService: {}
      }
    };
  }
  @test
  async normal() {
    const ctx = await this.newContext("toto");
    ctx.setHttpContext(new HttpContext("localhost", "GET", "/version"));
    await emitCoreEvent("Webda.Request", { context: ctx });
    await emitCoreEvent("Webda.Result", { context: ctx });
    ctx.setHttpContext(new HttpContext("localhost", "PUT", "/version"));
    await emitCoreEvent("Webda.Request", { context: ctx });
    await emitCoreEvent("Webda.Result", { context: ctx });
    await this.execute(ctx, "localhost", "GET", "/metrics");
    await this.webda.getService<any>("PrometheusService").serveMetrics(ctx);
    await emitCoreEvent("Webda.Request", { context: ctx });
    await emitCoreEvent("Webda.Result", { context: ctx });
    // TODO Revisit
    // this.webda.getGlobalParams().metrics = false;
    // Fake metrics should return 0 for timer
    // assert.strictEqual((<Histogram>this.webda.getMetric(Histogram, { name: "test", help: "fake" })).startTimer()(), 0);
  }
}

@suite
class PartitionedPrometheusTest extends WebdaInternalTest {
  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      services: {
        PrometheusService: { url: "", partitionHistogram: true }
      }
    };
  }

  @test
  async histogramsArePartitionedByRequestAndServedOnTheDefaultUrl() {
    const ctx = await this.newContext("toto");
    ctx.setHttpContext(new HttpContext("localhost", "PUT", "/partitioned"));
    await emitCoreEvent("Webda.Request", { context: ctx });
    await emitCoreEvent("Webda.Result", { context: ctx });
    // Without url the metrics are served on /metrics
    const route = useRouter().getRoutes()["/metrics"];
    assert.strictEqual(route?.[0].executor, "PrometheusService");
    const scrape = await this.newContext("");
    scrape.getHttpContext().setClientIp("127.0.0.1");
    await route[0]._method(scrape);
    const metrics = scrape.getOutput();
    for (const name of ["http_request_duration_milliseconds", "http_request_sizes", "http_response_sizes"]) {
      assert.match(
        metrics,
        new RegExp(`${name}_count\\{handler="unmatched",method="PUT",statuscode="\\d+"\\} 1`),
        `${name} is partitioned`
      );
    }
  }
}

@suite
class BoundedLabelsPrometheusTest extends WebdaInternalTest {
  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      services: {
        PrometheusService: { labels: { env: "test" } }
      }
    };
  }

  @test
  async requestsAreLabelledWithTheirRouteTemplate() {
    const service = this.webda.getService<PrometheusService>("PrometheusService");
    (<any>service).addRoute("/probe/{id}", ["GET", "PUT"], async (ctx: WebContext) => {
      ctx.write("hello");
    });
    for (let i = 0; i < 50; i++) {
      await serve("GET", `/nowhere${i}?token=secret${i}`);
    }
    await serve("GET", "/probe/one?token=secret");
    await serve("GET", "/probe/two");
    await serve("PUT", "/probe/three");
    await serve("PUT", "/probe/four", ctx => ctx.setHeader("Content-Length", "12"));
    const metrics = await scrape(service, "10.1.2.3");
    assert.doesNotMatch(metrics, /nowhere|secret|probe\/one/);
    const series = metrics.split("\n").filter(l => l.startsWith("http_request_total{"));
    assert.deepStrictEqual(series.sort(), [
      'http_request_total{handler="/probe/{id}",method="GET",statuscode="200",env="test"} 2',
      'http_request_total{handler="/probe/{id}",method="PUT",statuscode="200",env="test"} 2',
      'http_request_total{handler="unmatched",method="GET",statuscode="404",env="test"} 50'
    ]);
    assert.match(metrics, /http_request_duration_milliseconds_count\{env="test"\} 54/);
    assert.match(metrics, /http_request_in_flight\{env="test"\} 0/);
    // The body written, then the declared length
    assert.match(metrics, /http_response_sizes_sum\{env="test"\} 17/);
    assert.match(metrics, /http_request_sizes_count\{env="test"\} 2/);
  }

  @test
  async aParameterChangeDoesNotCountRequestsTwice() {
    const service = this.webda.getService<PrometheusService>("PrometheusService");
    const base = { url: "", partitionHistogram: true };
    try {
      // The listeners of the requests are registered again with the new URL
      assert.deepStrictEqual(await changeParameters({ PrometheusService: { ...base, url: "/stats" } }), []);
      assert.strictEqual(service["unsubscribe"].length, 3);
      await serve("DELETE", "/once");
      const metrics = await scrape(service, "127.0.0.1");
      assert.match(
        metrics,
        /http_request_total\{handler="unmatched",method="DELETE",statuscode="404",env="test"\} 1\n/
      );
      assert.deepStrictEqual(
        await changeParameters({ PrometheusService: { ...base, includeRequestMetrics: false } }),
        []
      );
      await serve("DELETE", "/unobserved");
      const requests = (text: string) => text.split("\n").filter(l => l.startsWith("http_request_total"));
      assert.deepStrictEqual(requests(await scrape(service, "127.0.0.1")), requests(metrics));
    } finally {
      await changeParameters({});
    }
  }

  @test
  async theRouteAndTheDedicatedPortFollowTheParameters() {
    const service = this.webda.getService<PrometheusService>("PrometheusService");
    const served = (url: string) => useRouter().getRoutes()[url]?.length ?? 0;
    // The names of the metrics are given once
    assert.deepStrictEqual(getStartReads("PrometheusService"), ["includeNodeMetrics", "labels", "prefix"]);
    assert.deepStrictEqual([served("/metrics"), served("/stats")], [1, 0]);
    try {
      assert.deepStrictEqual(await changeParameters({ PrometheusService: { url: "/stats" } }), []);
      assert.deepStrictEqual([served("/metrics"), served("/stats")], [0, 1]);
      const moved = { portNumber: 21802, bind: "127.0.0.1" };
      assert.deepStrictEqual(await changeParameters({ PrometheusService: moved }), []);
      assert.deepStrictEqual([served("/metrics"), served("/stats")], [0, 0]);
      const first = service.http!;
      assert.strictEqual((await fetch("http://127.0.0.1:21802/metrics")).status, 200);
      assert.deepStrictEqual(await changeParameters({ PrometheusService: { ...moved, portNumber: 21803 } }), []);
      assert.strictEqual(first.listening, false);
      assert.strictEqual((await fetch("http://127.0.0.1:21803/metrics")).status, 200);
      // A port that cannot be listened on is refused: the former one is served again
      const messages = await changeParameters({ PrometheusService: { ...moved, portNumber: 70000 } });
      assert.match(messages.join(), /PrometheusService refuses its new parameters and keeps the former ones/);
      assert.strictEqual((await fetch("http://127.0.0.1:21803/metrics")).status, 200);
    } finally {
      await changeParameters({});
    }
    assert.strictEqual(service.http, undefined);
    assert.deepStrictEqual([served("/metrics"), served("/stats")], [1, 0]);
  }

  @test
  async aResultWithoutItsRequestIsIgnored() {
    const ctx = new WebContext(new HttpContext("localhost", "GET", "/orphan"));
    await emitCoreEvent("Webda.UpdateContextRoute", { context: ctx, route: "/orphan" });
    await emitCoreEvent("Webda.Result", { context: ctx });
    const metrics = await scrape(this.webda.getService<PrometheusService>("PrometheusService"), "127.0.0.1");
    assert.doesNotMatch(metrics, /orphan/);
  }

  @test
  labelsTakeTheirValuesInFixedSets() {
    assert.deepStrictEqual(getRequestLabels(undefined, "get", 200), {
      handler: "unmatched",
      method: "GET",
      statuscode: 200
    });
    assert.deepStrictEqual(getRequestLabels("/a/{b}", "PROPFIND-" + "x".repeat(50), 99999), {
      handler: "/a/{b}",
      method: "_OTHER",
      statuscode: "invalid"
    });
    assert.strictEqual(getRequestLabels("/a", "GET", 200.5).statuscode, "invalid");
    assert.strictEqual(getRequestLabels("/a", "GET", 99).statuscode, "invalid");
  }

  @test
  async metricsAreServedToPrivateNetworksOnly() {
    const service = this.webda.getService<PrometheusService>("PrometheusService");
    for (const ip of ["127.0.0.1", "::1", "::ffff:10.0.0.4", "172.20.1.1", "192.168.1.1", "100.64.3.2", "fd00::1"]) {
      assert.ok((await scrape(service, ip)).length > 0, `${ip} is served`);
    }
    for (const ip of ["8.8.8.8", "172.32.0.1", "2001:db8::1", "not an address", undefined]) {
      await assert.rejects(() => scrape(service, ip), WebdaError.Forbidden, `${ip} is refused`);
    }
  }
}

@suite
class AllowedNetworksPrometheusTest extends WebdaInternalTest {
  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      services: {
        PrometheusService: { includeNodeMetrics: false, allowedSubnets: "203.0.113.0/24, 198.51.100.7" as any }
      }
    };
  }

  @test
  async aListCanBeAString() {
    const service = this.webda.getService<PrometheusService>("PrometheusService");
    assert.ok(service.isScraperAllowed("203.0.113.9"));
    assert.ok(service.isScraperAllowed("198.51.100.7"));
    assert.ok(!service.isScraperAllowed("127.0.0.1"));
    // An empty value allows nobody
    assert.deepStrictEqual(new PrometheusParameters().load({ allowedSubnets: "" }).allowedSubnets, []);
  }

  @test
  async theNetworksFollowTheParameters() {
    const service: any = this.webda.getService<PrometheusService>("PrometheusService");
    const base = { includeNodeMetrics: false };
    const checker = service.isAllowedNetwork;
    service.isScraperAllowed("203.0.113.9");
    assert.strictEqual(service.isAllowedNetwork, checker);
    try {
      assert.deepStrictEqual(
        await changeParameters({ PrometheusService: { ...base, allowedSubnets: ["10.0.0.0/8"] } }),
        []
      );
      assert.ok(service.isScraperAllowed("10.1.1.1"));
      assert.ok(!service.isScraperAllowed("203.0.113.9"));
      // An invalid network is refused: the former ones are kept
      const messages = await changeParameters({ PrometheusService: { ...base, allowedSubnets: ["10.0.0.0/99"] } });
      assert.match(messages.join(), /PrometheusService refuses/);
      assert.ok(service.isScraperAllowed("10.1.1.1"));
    } finally {
      await changeParameters({});
    }
  }

  @test
  async anInvalidNetworkRefusesTheStart() {
    for (const network of ["10.0.0.0/33", "foo", 12]) {
      const service = new PrometheusService(
        "Metrics",
        new PrometheusParameters().load({ includeNodeMetrics: false, allowedSubnets: ["10.0.0.0/8", network] })
      );
      assert.throws(() => service.resolve(), {
        message: `Metrics: allowedSubnets has an invalid network "${network}": use a CIDR or an IP address`
      });
    }
  }
}

@suite
class InFlightPrometheusTest extends WebdaInternalTest {
  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      services: {
        PrometheusService: { includeNodeMetrics: false, prefix: "inflight_" }
      }
    };
  }

  @test
  async onlyTheRequestsWithAResultAreInFlight() {
    const service = this.webda.getService<PrometheusService>("PrometheusService");
    const inFlight = async () => (await service.metrics.http_request_in_flight.get()).values[0].value;
    const request = async (headers: any, stream?: any) => {
      const context = new WebContext(new HttpContext("localhost", "GET", "/", "http", 80, headers), stream);
      await emitCoreEvent("Webda.Request", { context });
      return context;
    };
    // Their transport never reports the end of these
    await request({ Upgrade: "WebSocket", Connection: "Upgrade" });
    await request({ "content-type": "application/grpc+proto" });
    assert.strictEqual(await inFlight(), 0);
    // The headers alone do not hide a request the HTTP server answers
    const response = Object.assign(new PassThrough(), { writeHead: () => {} });
    const contexts = [
      await request({}),
      await request({ Upgrade: "websocket" }, response),
      await request({ "content-type": "application/grpc" }, response)
    ];
    assert.strictEqual(await inFlight(), 3);
    for (const context of contexts) {
      await emitCoreEvent("Webda.Result", { context });
    }
    assert.strictEqual(await inFlight(), 0);
  }
}

@suite
class TokenPrometheusTest extends WebdaInternalTest {
  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      services: {
        PrometheusService: {
          portNumber: 21801,
          bind: "127.0.0.1",
          token: "scraper-token",
          includeNodeMetrics: false,
          includeRequestMetrics: false
        }
      }
    };
  }

  @test
  async theTokenIsRequired() {
    const service = this.webda.getService<PrometheusService>("PrometheusService");
    await assert.rejects(() => scrape(service, "127.0.0.1"), WebdaError.Forbidden);
    await assert.rejects(
      () => scrape(service, "127.0.0.1", { authorization: "Bearer scraper-token2" }),
      WebdaError.Forbidden
    );
    // The token does not replace the network check
    await assert.rejects(
      () => scrape(service, "8.8.8.8", { authorization: "Bearer scraper-token" }),
      WebdaError.Forbidden
    );
    assert.ok(await scrape(service, "127.0.0.1", { authorization: "Bearer scraper-token" }));
  }

  @test
  async theDedicatedPortAppliesTheSameChecks() {
    const url = "http://127.0.0.1:21801/metrics";
    const anonymous = await fetch(url);
    assert.strictEqual(anonymous.status, 403);
    assert.strictEqual(await anonymous.text(), "");
    const authorization = "Bearer scraper-token";
    const allowed = await fetch(url, { headers: { authorization } });
    assert.strictEqual(allowed.status, 200);
    assert.match(await allowed.text(), /webda_/);
    assert.strictEqual((await fetch(url, { method: "POST", headers: { authorization } })).status, 404);

    const service = this.webda.getService<PrometheusService>("PrometheusService");
    const metrics = register.metrics;
    register.metrics = async () => {
      throw new Error("collect failed");
    };
    try {
      assert.strictEqual((await fetch(url, { headers: { authorization } })).status, 500);
    } finally {
      register.metrics = metrics;
    }

    try {
      await changeParameters({ PrometheusService: { allowedSubnets: ["10.0.0.0/8"] } });
      assert.strictEqual((await fetch(url, { headers: { authorization } })).status, 403);
      assert.strictEqual(service.http!.listening, true);
    } finally {
      await changeParameters({});
    }
  }

  @test
  async aFailureAfterTheHeadersOnlyEndsTheResponse() {
    const service = this.webda.getService<any>("PrometheusService");
    let ended = false;
    const res: any = {
      headersSent: true,
      writeHead: () => {
        throw new Error("closed");
      },
      end: () => {
        ended = true;
      }
    };
    await service.serveDedicated({ method: "POST", url: "/metrics", headers: {}, socket: {} }, res);
    assert.ok(ended);
  }
}
