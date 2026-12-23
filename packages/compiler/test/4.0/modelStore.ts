import { CoreModel } from "@webda/core";

export class Task extends CoreModel {
  status: string;

  static async open() {
    return (await this.store().query("status = 'open'")).results;
  }

  static async close(uuid: string) {
    return this.store().conditionalPatch(uuid, { status: "closed" }, "status", "open");
  }
}

export async function report() {
  const { results } = await Task.store().query(`status = 'done' LIMIT 10`);
  for await (const task of Task.store().iterate()) {
    results.push(task);
  }
  return results;
}
