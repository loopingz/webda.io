import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useCore, useService } from "./hooks.js";
import { WebdaApplicationTest } from "../test/application.js";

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
  aNewConfigurationReplacesTheExclusions() {
    const services = Object.fromEntries(LISTS.map(name => [name, { operations: ["!Audit.Actor"] }]));
    (useCore() as any).updateConfiguration({ services });
    for (const name of ["Operations", "Audit"]) {
      assert.strictEqual(this.isIncluded(name, "Audit.Actor"), false, name);
    }
    // Its routes are created at the start: its list still tells what it serves
    assert.strictEqual(this.isIncluded("REST", "Audit.Actor"), true);
    assert.strictEqual(this.isIncluded("REST", "Audit.Query"), false);
  }
}
