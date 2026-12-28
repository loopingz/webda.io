// organize-imports-ignore
import { useRepository } from "@webda/models";
import { bind } from "@webda/ql";
import * as assert from "assert";
import { vi } from "vitest";
import type { FlowDefinition, Stmt } from "../src/graph.js";
import { WorkflowInstance } from "../src/models/workflowinstance.model.js";
import { WorkflowSignal } from "../src/models/workflowsignal.model.js";
import { WorkflowTask } from "../src/models/workflowtask.model.js";
import { task, WorkflowTestBase } from "./fixture.js";

/**
 * What a store changes: the pages of the waits and of the signals, and the count of the child flows
 */
export class SignalTargetsTestBase extends WorkflowTestBase {
  /**
   * A flow returning the payload of a wait whose key is its input
   * @param wait - other fields of the wait
   * @param before - statements before the wait
   * @returns the flow
   */
  waiting(wait: any = {}, before: Stmt[] = []): FlowDefinition {
    return this.flow(
      [
        ...before,
        task("w/wait", "Wait.ForEvent", { obj: { name: { lit: "paid" }, key: { var: "order" }, ...wait } }, "paid"),
        { kind: "return", id: "w/ret", value: { var: "paid" } }
      ],
      ["order"]
    );
  }

  /**
   * Make the stores of the waits and of the signals answer two rows a page, until the mocks are restored
   */
  smallPages() {
    for (const model of [WorkflowTask, WorkflowSignal]) {
      const { repository } = useRepository(model as any) as any;
      const query = repository.query.bind(repository);
      vi.spyOn(repository, "query").mockImplementation(async (q: any, ...args: any[]) => {
        if (typeof q !== "string") {
          q.limit = Math.min(q.limit ?? 2, 2);
          return query(q, ...args);
        }
        const text = args[0] ? bind(q, args[0]) : q;
        const limited = /LIMIT \d+/.test(text)
          ? text.replace(/LIMIT (\d+)/, (_m, n) => `LIMIT ${Math.min(+n, 2)}`)
          : `${text} LIMIT 2`;
        return query(limited);
      });
    }
  }

  /**
   * A signal reaches its target behind the waits and the signals of others
   */
  async behindOthers() {
    const def = this.waiting({ allow: { arr: [{ lit: "alice" }, { lit: "boss" }] } });
    for (let i = 0; i < 5; i++) await this.launch(def, { order: "o1" }, "mallory");
    const uuids: string[] = [];
    for (let i = 0; i < 4; i++) uuids.push(await this.launch(def, { order: "o1" }, "alice"));
    assert.deepStrictEqual(await this.signal("boss", "paid", "o1", 1, { instance: uuids[3] }), { delivered: 1 });
    assert.deepStrictEqual(await this.signal("alice", "paid", "o1", 2), { delivered: 3 });
    uuids.push(await this.launch(def, { order: "o1" }, "alice"));
    assert.deepStrictEqual(await this.signal(undefined, "paid", "o1", 3, { launcher: "alice" }), { delivered: 1 });
    assert.deepStrictEqual(
      await Promise.all(uuids.map(async uuid => (await this.instance(uuid)).output)),
      [2, 2, 2, 1, 3]
    );
    // The kept signals of others, with a name or without
    for (let i = 0; i < 5; i++) {
      await this.signal("boss", "paid", "o2", i, i % 2 ? { launcher: "bob" } : {});
      await this.signal(undefined, "paid", "o2", i, i % 2 ? { instance: "none" } : {});
    }
    await this.signal("boss", "paid", "o2", "mine", { launcher: "alice" });
    assert.strictEqual((await this.instance(await this.launch(def, { order: "o2" }, "alice"))).output, "mine");
    // Every wait of the system
    for (let i = 0; i < 5; i++) await this.launch(this.waiting(), { order: "o3" });
    assert.deepStrictEqual(await this.signal(undefined, "paid", "o3", 1), { delivered: 5 });
  }

  /**
   * A launch that starts and awaits four child flows, two being allowed at the same time
   */
  async startsFour() {
    const child = this.flow([task("c/wait", "Wait.ForEvent", { lit: { name: "go", key: "k" } })]);
    const start = (id: string) => task(id, "Workflow.Start", { lit: { flow: child.id } });
    const parent = this.flow([
      {
        kind: "parallel",
        id: "p",
        branches: [[task("p/a", child.id)], [start("p/b")], [task("p/c", child.id)], [start("p/d")]]
      }
    ]);
    const uuid = await this.launch(parent, {}, "alice");
    await this.drain();
    const instance = await this.instance(uuid);
    assert.strictEqual(instance.error?.code, "TreeLimit");
    const children = async () => (await WorkflowInstance.query(`flowId = '${child.id}'`)).results as WorkflowInstance[];
    assert.strictEqual((await children()).length, 2);
    // Ended, cancelled: each one leaves its place
    const [first, second] = await children();
    const one = this.flow([start("o")]);
    const more = async () => {
      const next = await this.launch(one, {}, "alice");
      await WorkflowInstance.ref(next).patch({ root: uuid } as any);
      await this.drain();
      return (await this.instance(next)).error?.code;
    };
    // The instance that starts it is one of the tree
    this.service.getParameters().maxDescendants = 3;
    assert.strictEqual(await more(), "TreeLimit");
    await this.signal("alice", "go", "k", 1, { instance: first.uuid });
    assert.strictEqual(await more(), undefined);
    await this.service["cancelTree"](second.uuid);
    assert.strictEqual(await more(), undefined);
    assert.strictEqual(await more(), "TreeLimit");
  }
}
