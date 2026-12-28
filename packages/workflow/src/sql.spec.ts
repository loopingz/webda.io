// organize-imports-ignore
import { suite, test } from "@webda/test";
import { useCore } from "@webda/core";
import { useRepository } from "@webda/models";
import * as assert from "assert";
import { vi } from "vitest";
import { WorkflowTask } from "./models/workflowtask.model.js";
import { SignalTargetsTestBase } from "../test/targets.js";
import { SQLiteStore, SQLiteStoreParameters } from "../test/sqlite.js";

@suite
class SQLTest extends SignalTargetsTestBase {
  store: SQLiteStore;

  /**
   * Keep the instances, the tasks and the signals in SQL
   */
  async beforeAll() {
    await super.beforeAll();
    const models = ["Webda/WorkflowInstance", "Webda/WorkflowTask", "Webda/WorkflowSignal"];
    this.store = new SQLiteStore("SQL", new SQLiteStoreParameters().load({ table: "workflows", models }));
    this.registerService(this.store as any, "SQL");
    await this.store.resolve().init();
  }

  /**
   * Close the database
   */
  async afterAll() {
    await this.store.stop();
    delete useCore().getServices()["SQL"];
    await super.afterAll();
  }

  @test
  async aTargetBehindAPageOfWaits() {
    assert.strictEqual((useRepository(WorkflowTask as any) as any).repository.constructor.name, "SQLRepository");
    this.smallPages();
    try {
      await this.behindOthers();
    } finally {
      vi.restoreAllMocks();
    }
  }

  @test
  async childFlowsAreCountedByTheStore() {
    this.service.getParameters().maxDescendants = 2;
    await this.startsFour();
  }
}
