import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TestApplication, WebdaApplicationTest } from "@webda/core/test";
import { useModel, useService } from "@webda/core";
import type { Project } from "../src/models/Project.model.js";
import type { Task } from "../src/models/Task.model.js";
import type { TaskService } from "../src/services/task.service.js";

const appDir = resolve(import.meta.dirname, "..");

/**
 * Loads this application from its directory
 */
class AppTestApplication extends TestApplication {
  getNamespace() {
    return "__NAMESPACE__";
  }

  filterModule(_filename: string): boolean {
    return true;
  }
}

@suite
class AppTest extends WebdaApplicationTest {
  getTestConfiguration(): string {
    return appDir;
  }

  getApplication() {
    return new AppTestApplication(this.getTestConfiguration());
  }

  /**
   * Keep webda.config.json as is: the default would replace the store with a MemoryStore
   */
  async tweakApp() {}

  @test
  async configuredServicesStart() {
    const config = JSON.parse(readFileSync(resolve(appDir, "webda.config.json"), "utf8"));
    const started = Object.keys(this.webda.getServices());
    for (const name of Object.keys(config.services)) {
      assert.ok(started.includes(name), `${name} should start`);
    }
  }

  @test
  async summarizesTheTasksOfAProject() {
    const ProjectModel = useModel<typeof Project>("__NAMESPACE__/Project");
    const TaskModel = useModel<typeof Task>("__NAMESPACE__/Task");
    const project = await ProjectModel.create({ name: "Launch" });
    await TaskModel.create({ title: "Write the docs", done: true, project: project.getUUID() });
    await TaskModel.create({ title: "Ship it", done: false, project: project.getUUID() });
    const summary = await useService<TaskService>("TaskService").summary(project.getUUID());
    assert.deepStrictEqual(summary, { open: 1, done: 1 });
  }
}
