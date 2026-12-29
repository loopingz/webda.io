import { Project } from "ts-morph";
import { expect, suite, test } from "vitest";
import { readForUpdate } from "./forUpdate.js";
import { WebdaMorpher } from "./morpher.js";

suite("readForUpdate", () => {
  /**
   * Run the module on a source
   * @param source - content of the file
   * @returns the migrated content
   */
  function transform(source: string): string {
    const project = new Project({ useInMemoryFileSystem: true });
    const sourceFile = project.createSourceFile("test.ts", source);
    readForUpdate(sourceFile);
    return sourceFile.getFullText();
  }

  test("reads for update what the same function saves", () => {
    const source = `
export async function close(uuid: string) {
  const task = await Task.ref(uuid).get();
  task.done = true;
  await task.save();
}
export const rename = async (uuid: string, name: string) => {
  const task = (await Task.ref(uuid).get()) as Task;
  Object.assign(task, { name });
  const later = async () => task.save();
  await later();
};
class Tasks {
  async touch(uuid: string) {
    let task: Task = await this.model.ref(uuid).get();
    task.touched = Date.now();
    return task.save();
  }
}
`;
    expect(transform(source)).toBe(
      source
        .replace("Task.ref(uuid).get();\n  task.done", "Task.ref(uuid).getForUpdate();\n  task.done")
        .replace("(await Task.ref(uuid).get()) as Task", "(await Task.ref(uuid).getForUpdate()) as Task")
        .replace("this.model.ref(uuid).get()", "this.model.ref(uuid).getForUpdate()")
    );
  });

  test("leaves what is only read, saved elsewhere or read another way", () => {
    const source = `
export async function read(uuid: string) {
  const task = await Task.ref(uuid).get();
  return task.name;
}
export async function other(uuid: string) {
  const task = await Task.ref(uuid).get();
  const save = async () => {
    const task = new Task();
    await task.save();
  };
  await save();
  return task;
}
export async function elsewhere(uuid: string) {
  const task = await Task.ref(uuid).get();
  await store(task);
  const cached = await cache.get();
  await cached.save();
  const first = await Task.ref(uuid).get("field");
  await first.save();
  const { name } = await Task.ref(uuid).get();
  const pending = Task.ref(uuid).get();
  await (await pending).save();
  const found = await tasks.get();
  await found.save(true);
  const waited = await pending;
  await waited.save();
  const loaded = await load();
  await loaded.save();
  const built = await factory(uuid).get();
  await built.save();
  const looked = await Task.find(uuid).get();
  await looked.save();
}
async function store(task: Task) {
  await task.save();
}
`;
    expect(transform(source)).toBe(source);
  });

  test("migrates a file outside of any function, and is a module of the morpher", () => {
    expect(transform(`const task = await Task.ref("a").get();\nawait task.save();\n`)).toBe(
      `const task = await Task.ref("a").getForUpdate();\nawait task.save();\n`
    );
    expect(new WebdaMorpher().modules.forUpdate).toBe(readForUpdate);
  });
});
