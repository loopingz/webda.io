import { suite, test } from "@webda/test";
import { registerRequestTracer, Route, Service, ServiceParameters, useDynamicService, WebContext } from "@webda/core";
import { expect } from "vitest";
import { addAzureModda, AzureTest } from "../../test/fixture.js";
import { AzureFunctionServer, AzureFunctionServerParameters } from "./functionserver.service.js";

/**
 * Service with a route that changes something
 */
class ChangeService extends Service {
  /**
   * @param ctx - the context
   */
  @Route("/change", ["GET", "POST"])
  async change(ctx: WebContext) {
    ctx.write("changed");
  }
}

/**
 * The origins the router accepts, through the Azure Functions server
 */
@suite
class FunctionServerOriginTest extends AzureTest {
  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: {
        ignoreBeans: true,
        website: ["https://ui.example.com"],
        csrfOrigins: ["https://forms.example.com"]
      },
      services: { Function: { type: "Test/Function" }, Change: { type: "Test/Change" } }
    };
  }

  /** @override */
  async tweakApp(app) {
    await super.tweakApp(app);
    addAzureModda(app, "Test/Function", AzureFunctionServer, AzureFunctionServerParameters);
    addAzureModda(app, "Test/Change", ChangeService, ServiceParameters);
  }

  /**
   * Send a request to the function
   * @param origin - Origin header
   * @param method - HTTP method
   * @returns the response of the function
   */
  send(origin: string, method: string = "POST") {
    return useDynamicService<AzureFunctionServer>("Function").handleRequest(
      {
        url: "https://api.example.com/change",
        method,
        headers: new Headers({ origin }),
        arrayBuffer: async () => new ArrayBuffer(0)
      } as any,
      { invocationId: "1" } as any
    );
  }

  @test
  async acceptedOrigins() {
    for (const origin of ["https://api.example.com", "https://forms.example.com", "https://ui.example.com"]) {
      const response = await this.send(origin);
      expect(response.status, origin).toBe(200);
      expect(response.headers["Access-Control-Allow-Origin"]).toBe(
        origin === "https://ui.example.com" ? origin : undefined
      );
    }
  }

  @test
  async refusedOrigins() {
    const statuses: number[] = [];
    registerRequestTracer({ trace: async (_request, fn) => fn({ setStatus: code => statuses.push(code) }) });
    try {
      for (const origin of ["https://other.example.net", "http://api.example.com", "null"]) {
        const response = await this.send(origin);
        expect(response.status, origin).toBe(403);
        expect(response.headers).toMatchObject({ Vary: "Origin" });
        expect(response.cookies).toEqual([]);
      }
      expect(statuses).toEqual([403, 403, 403]);
      // A read is answered, without the CORS headers that would let the page of the other site see it
      const read = await this.send("https://other.example.net", "GET");
      expect(read.status).toBe(200);
      expect(Object.keys(read.headers).filter(h => h.toLowerCase().startsWith("access-control"))).toEqual([]);
    } finally {
      registerRequestTracer(undefined);
    }
  }
}
