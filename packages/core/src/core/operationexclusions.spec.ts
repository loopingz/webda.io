import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useService } from "./hooks.js";
import { WebdaApplicationTest } from "../test/application.js";
import { changeParameters, getStartReads } from "../test/parameterchanges.js";

const LISTS = ["REST", "Operations", "Audit"];

/** The configuration of a service is loaded several times when the application starts */
@suite
class OperationExclusionsTest extends WebdaApplicationTest {
  /** @returns the application configuration */
  getTestConfiguration(): any {
    const operations = ["*", "!Audit.Query"];
    return {
      parameters: { ignoreBeans: true },
      services: {
        REST: { type: "Webda/RESTOperationsTransport", operations },
        Operations: { type: "Webda/OperationsTransport", operations },
        Audit: { type: "Webda/AuditService", operations, exposeReadOperations: true }
      }
    };
  }

  /**
   * @param name - the service
   * @param id - the operation
   * @returns whether the service includes it
   */
  isIncluded(name: string, id: string): boolean {
    return (useService(name as any) as any).getParameters().isIncluded(id);
  }

  @test
  excludedOperationsStayExcludedOnceStarted() {
    for (const name of LISTS) {
      assert.strictEqual(this.isIncluded(name, "Audit.Actor"), true, name);
      assert.strictEqual(this.isIncluded(name, "Audit.Query"), false, name);
    }
  }

  @test
  async aNewConfigurationReplacesTheExclusions() {
    // Only the transport that created its routes from the list read it when it started
    assert.ok(getStartReads("REST").includes("operations"));
    assert.ok(!getStartReads("Operations").includes("operations"));
    const services = Object.fromEntries(LISTS.map(name => [name, { operations: ["!Audit.Actor"] }]));
    const messages = await changeParameters(services);
    assert.deepStrictEqual(
      messages.filter(message => message.includes("once the application restarts")),
      [
        "WARN REST may only use the new value of operations once the application restarts: " +
          "it read it at its start, outside a parameters.with() callback: " +
          "an operation that it excludes is still served until then"
      ]
    );
    for (const name of LISTS) {
      assert.deepStrictEqual((useService(name as any) as any).getParameters().operations, ["!Audit.Actor"], name);
      assert.strictEqual(this.isIncluded(name, "Audit.Actor"), false, name);
      assert.strictEqual(this.isIncluded(name, "Audit.Query"), true, name);
    }
  }
}
