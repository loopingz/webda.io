// organize-imports-ignore
import { suite, test } from "@webda/test";
import { runAsSystem, useCore } from "@webda/core";
import { useRepository } from "@webda/models";
import { parse } from "@webda/ql";
import * as assert from "assert";
import { readFileSync } from "fs";
import { vi } from "vitest";
import { task } from "../test/fixture.js";
import { WorkflowInstance } from "./models/workflowinstance.model.js";
import { WorkflowTask } from "./models/workflowtask.model.js";
import { SignalTargetsTestBase } from "../test/targets.js";
import { SQLiteStore, SQLiteStoreParameters } from "../test/sqlite.js";
import { useSchemaDefaults } from "@webda/core/lib/test/objects.js";
import { join } from "node:path";

// SQLiteStore comes from the sources of its package, whose module is not loaded
useSchemaDefaults(join(import.meta.dirname, "../../sqlite"));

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

  @test
  async theDocumentedIndexesAreUsed() {
    const readme = readFileSync("README.md", "utf8");
    const sql = readme.match(/```sql\n-- SQLite\n([^`]*)```/)![1];
    const client = this.store.getClient()!;
    for (const statement of sql.split(";").filter(s => s.trim())) await client.query(statement);
    const plan = async (model: any, filter: string) => {
      const args: any[] = [];
      const query = (useRepository(model) as any).repository.buildCountSQL(parse(filter).filter, undefined, args);
      return JSON.stringify((await client.query(`EXPLAIN QUERY PLAN ${query}`, args)).rows);
    };
    const active = "root = 'r' AND (status = 'RUNNING' OR status = 'WAITING')";
    assert.match(await plan(WorkflowInstance, active), /workflows_root/);
    assert.match(await plan(WorkflowTask, "instance = 'i' AND key = 'k'"), /workflows_instance/);
  }

  @test
  async finishedInstancesAreRemoved() {
    const flow = this.flow([task("a", "Date.Now")]);
    const [old, recent] = [await this.launch(flow, {}, "alice"), await this.launch(flow, {}, "alice")];
    await this.drain();
    await WorkflowInstance.ref(old).patch({ updatedAt: 1 } as any);
    const before = Date.now() - 3_600_000;
    await runAsSystem(async () => {
      const finished = "(status = 'SUCCESS' OR status = 'ERROR' OR status = 'CANCELLED') AND updatedAt < ? LIMIT 100";
      for (;;) {
        const { results } = await WorkflowInstance.query(finished, [before]);
        if (!results.length) break;
        for (const { uuid } of results as WorkflowInstance[]) {
          for (const row of (await WorkflowTask.query("instance = ?", [uuid])).results as WorkflowTask[]) {
            await WorkflowTask.ref(row.uuid).delete();
          }
          await WorkflowInstance.ref(uuid).delete();
        }
      }
    });
    assert.strictEqual(await WorkflowInstance.ref(old).exists(), false);
    assert.strictEqual((await this.tasks(old)).length, 0);
    assert.strictEqual((await this.tasks(recent)).length, 1);
  }
}
