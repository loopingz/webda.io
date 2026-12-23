import { CoreModel } from "@webda/core";

export class Task extends CoreModel {
  status: string;

  static async open() {
    return (await this.query("status = 'open'")).results;
  }

  static async close(uuid: string) {
    return this.store().conditionalPatch(uuid, { status: "closed" }, "status", "open");
  }
}

export async function report() {
  const { results } = await Task.query(`status = 'done' LIMIT 10`);
  for await (const task of Task.iterate("")) {
    results.push(task);
  }
  return results;
}
