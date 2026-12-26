import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findTscBinary } from "./patch-tsc.ts";
import { emitProject } from "./schema/worker.ts";

/** Stand-ins with one type of each kind an accessor is generated for */
const RUNTIME = `
export const WEBDA_STORAGE: unique symbol = Symbol.for("webda.storage");
export class Model {
  [WEBDA_STORAGE]: Record<string, any> = {};
  toJSON(): any { return this; }
}
export class ServiceParameters {
  protected __storage: Record<string, any> = {};
  toJSON(): any { return { ...this.__storage }; }
}
class Secret {
  /** @WebdaAutoSetter */
  constructor(public v: number) {}
}
export type Hidden = Secret;
type Unit = "Small" | "Large" | { Name: string };
interface Unlisted { a: number }
export class Size {
  /** @WebdaAutoSetter */
  constructor(public v: "Small" | "Large" | { Name: string; Other?: number } | globalThis.Date) {}
}
export class Odd {
  /** @WebdaAutoSetter */
  constructor(public v: Unlisted | Unit) {}
}
export class ModelLink<T> {
  key?: string;
  constructor(public model: new () => T) {}
  /** @WebdaAutoSetter */
  set(value: string): void { this.key = value; }
}
export class ModelLinksAny<K = object> {
  items: (K | string)[] = [];
  /** @WebdaAutoSetter */
  set(value: (K | string)[]): void { this.items = value; }
  toJSON(): (K | string)[] { return this.items; }
}
export class ModelRelated<T, L> {
  constructor(public target: new () => T, public owner: L) {}
}
export type OneToMany<T> = ModelRelated<T, any>;
`;

const HEAD = `import { Hidden, Model, ModelLink, ModelLinksAny, ModelRelated, Odd, OneToMany, ServiceParameters, Size } from "./runtime.js";\n`;

describe("the declaration of an attribute that gets an accessor", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "accessor-declaration-")));
    write("package.json", `{ "type": "module" }`);
    write("src/runtime.ts", RUNTIME);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * Write a file of the project
   * @param file - its path
   * @param text - its content
   */
  function write(file: string, text: string) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }

  /**
   * Build the project, with the content mapper in `lib` and as TypeScript alone does in `tsc`
   * @param files - its sources, by name
   * @param options - more compiler options
   * @returns the errors of both, one by line
   */
  function build(files: Record<string, string>, options: object = {}) {
    for (const [name, text] of Object.entries(files)) write(`src/${name}`, text);
    const compilerOptions = {
      target: "es2022",
      module: "nodenext",
      strict: true,
      strictPropertyInitialization: false,
      declaration: true,
      types: [],
      rootDir: "src",
      outDir: "lib",
      ...options
    };
    write("tsconfig.json", JSON.stringify({ compilerOptions, include: ["src"] }));
    const { diagnostics } = emitProject(join(dir, "tsconfig.json"), join(dir, "src"), {
      storageModule: "./runtime.js"
    });
    const tsc = spawnSync(findTscBinary()!, ["-p", dir, "--outDir", join(dir, "tsc"), "--pretty", "false"], {
      cwd: dir,
      encoding: "utf8"
    });
    return { diagnostics: diagnostics.trim(), tsc: tsc.stdout.trim() };
  }

  const load = (path: string) => import(pathToFileURL(join(dir, path)).href);
  const read = (path: string) => readFileSync(join(dir, path), "utf8");

  const MODIFIERS = ["private", "protected", "public", "readonly", "private readonly", "protected readonly"];

  it.each(["Model", "ServiceParameters"])("keeps the modifiers, enforced as tsc does: %s", async base => {
    const types = ["Date", "Size", "ModelLink<Target>", "ModelLinksAny", "OneToMany<Target>"];
    const attributes = MODIFIERS.flatMap((modifier, m) =>
      types.map((type, t) => ({ modifier, type, name: `a${m}${t}` }))
    );
    const task = `${HEAD}export class Target extends Model {}
export class Task<T extends object = object, U = T> extends ${base} {
${attributes.map(({ modifier, type, name }) => `  /** Doc of ${name} */\n  ${modifier} ${name}: ${type};\n  ${modifier} o${name}?: ${type};`).join("\n")}
  readonly initial: Date = new Date(this.offset());
  readonly links: ModelLinksAny = new ModelLinksAny();
  private offset() { return 7; }
  constructor(at?: Date) {
    super();
    if (at) this.a30 = this.a40 = at;
  }
}
`;
    const use = (names: string[]) => `import { Task } from "./task.model.js";
declare const task: Task, other: any;
${names.map(name => `task.${name} = other;`).join("\n")}
export class Sub extends Task { run() { ${names.map(name => `this.${name} = other;`).join(" ")} } }
`;
    // A relation of several models is always read-only
    const names = attributes
      .filter(({ type }) => !type.startsWith("OneToMany"))
      .flatMap(({ name }) => [name, `o${name}`]);
    const failed = build({ "task.model.ts": task, "use.ts": use(names) });
    expect(failed.diagnostics).toBe(failed.tsc);
    expect(new Set(failed.tsc.match(/TS\d+/g))).toEqual(new Set(["TS2341", "TS2445", "TS2540"]));

    expect(build({ "task.model.ts": task, "use.ts": use([]) })).toEqual({ diagnostics: "", tsc: "" });
    const declarations = read("lib/task.model.d.ts").replace(/\s+/g, " ");
    for (const { modifier, type, name } of attributes) {
      if (modifier === "public") continue;
      const isPrivate = modifier.startsWith("private");
      const accessor = !modifier.endsWith("readonly") && !type.startsWith("OneToMany");
      const kept = accessor || modifier.endsWith("readonly") ? modifier : `${modifier} readonly`;
      expect(declarations).toContain(
        `/** Doc of ${name} */ ${kept} ${accessor ? "get " : ""}${name}${accessor ? "()" : ""}${isPrivate ? "" : `: ${type}`};`
      );
    }
    // The types see no setter, but what restores a stored value has it
    const { Task, Target } = await load("lib/task.model.js");
    const task_ = new Task(new Date(1));
    expect([task_.a30, task_.a40]).toEqual([new Date(1), new Date(1)]);
    expect(task_.initial).toEqual(new Date(7));
    expect(task_.links).toBe(task_.links);
    expect(task_.a34).toMatchObject({ target: Target, owner: task_ });
    for (const m of MODIFIERS.keys()) {
      task_[`a${m}0`] = "2020-01-01";
      expect(task_[`a${m}0`]).toEqual(new Date("2020-01-01"));
      task_[`a${m}2`] = "key";
      expect(task_[`a${m}2`]).toMatchObject({ model: Target, key: "key" });
      task_[`a${m}3`] = ["key"];
      expect(task_[`a${m}3`].toJSON()).toEqual(["key"]);
    }
    expect(task_.toJSON()).toMatchObject({ a00: new Date("2020-01-01"), a30: new Date("2020-01-01") });
  });

  it("keeps override, and an attribute redeclared as read-only", async () => {
    const base = `${HEAD}export class Base extends Model {
  first: Date;
  second: Date;
  third: Date;
  override toJSON() { return super.toJSON(); }
}
export abstract class Shape extends Model {
  abstract at: Date;
}
`;
    const sub = `import { Base, Shape } from "./base.model.js";
export class Sub extends Base {
  override first: Date = new Date(1);
  override readonly second: Date = new Date(2);
  override readonly third: Date = new Date(3);
  override toJSON() { return super.toJSON(); }
}
export class Square extends Shape {
  override at: Date = new Date(4);
  override toJSON() { return super.toJSON(); }
}
`;
    const options = { noImplicitOverride: true };
    expect(build({ "base.model.ts": base, "sub.model.ts": sub }, options)).toEqual({ diagnostics: "", tsc: "" });
    const { Sub, Square } = await load("lib/sub.model.js");
    const values = new Sub();
    expect([values.first, values.second, values.third]).toEqual([new Date(1), new Date(2), new Date(3)]);
    values.first = values.second = "2020-01-01";
    expect([values.first, values.second]).toEqual([new Date("2020-01-01"), new Date("2020-01-01")]);
    const square = new Square();
    square.at = "2020-01-01";
    expect(square.at).toEqual(new Date("2020-01-01"));

    const wrong = `import { Base, Shape } from "./base.model.js";
export class Sub extends Base {
  override missing: Date;
  override readonly missing2: Date;
  readonly second: Date = new Date(2);
}
export class Square extends Shape {}
new Sub().second = new Date();
`;
    const failed = build({ "sub.model.ts": wrong });
    expect(failed.diagnostics).toBe(failed.tsc);
    expect(failed.tsc.match(/TS\d+/g)).toEqual(["TS4113", "TS4113", "TS2515", "TS2540"]);
  });

  /** Decorators that record their calls */
  const DECORATORS = `
export const calls: any[] = [];
const described = (context: any, name: any) => (context?.kind ? { ...context, access: undefined, metadata: !!context.metadata, addInitializer: undefined } : name);
export function record(label: string): any {
  calls.push(["evaluated", label]);
  return (target: any, context: any, descriptor?: any) => {
    calls.push([label, typeof target, described(context, context), descriptor]);
  };
}
`;

  it.each([
    ["standard", {}],
    ["legacy", { experimentalDecorators: true }]
  ])("runs the decorators, as on the field: %s", async (_name, options) => {
    const task = `import { calls, record } from "./decorators.js";
${HEAD}export { calls };
export class Target extends Model {}
export class Task<T = object> extends Model {
  @record("1") @record("2") date?: Date;
  @record("3") /** Read by the schemas */ private hidden: Date = new Date(1);
  @(record("4")) readonly fixed: Date;
  @record("5")
  size: Size;
  @record("6") link: ModelLink<Target>;
  @record("7") others: OneToMany<Target>;
  @record("8") title: string;
}
export class Params extends ServiceParameters {
  @record("9") at: Date;
}`;
    const files = { "decorators.ts": DECORATORS, "task.model.ts": task };
    expect(build(files, options)).toEqual({ diagnostics: "", tsc: "" });
    const built = await load("lib/task.model.js");
    const plain = await load("tsc/task.model.js");
    expect(plain.calls).toHaveLength(18);
    expect(built.calls).toEqual(plain.calls);
    const values = new built.Task();
    values.date = values.hidden = values.fixed = "2020-01-01";
    values.link = "key";
    expect([values.date, values.hidden, values.fixed]).toEqual(Array(3).fill(new Date("2020-01-01")));
    expect(values.link.key).toBe("key");
    expect(values.others.owner).toBe(values);
  });

  it("applies what a standard decorator does to the value", async () => {
    const task = `${HEAD}
type Field<V> = ClassFieldDecoratorContext<unknown, V>;
export const seen: any[] = [];
const hide = (_: undefined, context: Field<any>) =>
  context.addInitializer(function (this: any) {
    Object.defineProperty(this, context.name, { enumerable: false, configurable: true, writable: true });
  });
const add = (days: number) => (_: undefined, context: Field<Date>) => (value: Date) => {
  seen.push(value);
  return new Date(value.getTime() + days);
};
const nothing = (_: undefined, context: Field<any>) => (value: any) => value;
const access = (_: undefined, context: Field<Date | undefined>) => {
  seen.push(context.access);
};
const own = (value: any, configurable: boolean) => (_: undefined, context: Field<any>) =>
  context.addInitializer(function (this: any) {
    Object.defineProperty(this, context.name, configurable ? { value, configurable, writable: true } : { get: () => value });
  });
export class Task extends Model {
  @hide hidden?: Date;
  @hide withValue: Date = new Date(1);
  @add(10) @add(200) later: Date = new Date(1);
  @nothing none?: Date;
  @access seen?: Date;
  @own("2020-01-01", true) given: Date;
  @own("own", false) getter: Date;
}
export class Params extends ServiceParameters {
  @hide hidden?: Date;
  shown?: Date;
}
`;
    expect(build({ "task.model.ts": task })).toEqual({ diagnostics: "", tsc: "" });
    const { Task, Params, seen } = await load("lib/task.model.js");
    const plain = await load("tsc/task.model.js");
    const values = new Task();
    expect(values.withValue).toEqual(new Date(1));
    expect(values.later).toEqual(new Date(211));
    expect(new plain.Task().later).toEqual(new Date(211));
    expect(seen.slice(1)).toEqual(plain.seen.slice(1));
    expect([values.none, values.given, values.getter]).toEqual([undefined, new Date("2020-01-01"), "own"]);
    const [{ has, get, set }] = seen;
    set(values, "2020-01-01");
    expect([has(values), has({}), get(values)]).toEqual([true, false, new Date("2020-01-01")]);
    values.hidden = values.withValue = "2020-01-01";
    expect([values.hidden, values.withValue]).toEqual([new Date("2020-01-01"), new Date("2020-01-01")]);
    expect(Object.keys(JSON.parse(JSON.stringify(values))).sort()).toEqual(["later", "seen"]);
    const params = new Params();
    params.hidden = params.shown = "2020-01-01";
    expect(params.hidden).toEqual(new Date("2020-01-01"));
    expect(JSON.stringify(params)).toBe(`{"shown":"2020-01-01T00:00:00.000Z"}`);
  });

  it("gives a legacy decorator the declared type, and applies the descriptor it returns", async () => {
    const task = `
export const types: any[] = [];
(Reflect as any).metadata = (key: string, type: any) => (_target: any, name: string) => { types.push([name, key, type]); };
${HEAD}const describe = (_target: any, _name: string): any => ({ get: () => "described", configurable: true });
const define = (target: any, name: string) => { Object.defineProperty(target, name, { get: () => "defined", configurable: true }); };
const none = (_target: any, _name: string) => {};
export class Task extends Model {
  @none at?: Date;
  @none size: Size;
  @describe first: Date;
  @define second: Date;
}
`;
    const options = { experimentalDecorators: true, emitDecoratorMetadata: true, useDefineForClassFields: false };
    expect(build({ "task.model.ts": task }, options)).toEqual({ diagnostics: "", tsc: "" });
    const built = await load("lib/task.model.js");
    const plain = await load("tsc/task.model.js");
    // The last type is the one that stays
    const typeOf = (types: any[], attribute: string) =>
      types.findLast(([name, key]) => name === attribute && key === "design:type")[2].name;
    for (const attribute of ["at", "size", "first"]) {
      expect(typeOf(built.types, attribute), attribute).toBe(typeOf(plain.types, attribute));
    }
    for (const { Task } of [built, plain]) {
      const values = new Task();
      expect([values.at, values.first, values.second]).toEqual([undefined, "described", "defined"]);
    }
  });

  it.each([true, false])("checks the decorators (experimentalDecorators: %s)", experimentalDecorators => {
    const text = `${HEAD}const text = (_: undefined, context: ClassFieldDecoratorContext<unknown, string>) => {};
const three = (_target: object, _name: string, _index: number) => {};
export class Task extends Model {
  @${experimentalDecorators ? "three" : "text"} at: Date;
  @missing due: Date;
}
`;
    const { diagnostics, tsc } = build({ "task.model.ts": text }, { experimentalDecorators });
    const positions = (output: string) => output.match(/^src\S+/gm)!.map(position => position.replace(/,\d+\).*/, ""));
    expect(positions(diagnostics)).toEqual(positions(tsc));
    expect(positions(tsc)).toHaveLength(2);
  });

  it("does not depend on the words of the initial value or of the type", async () => {
    const task = `${HEAD}type Stamp = Date;
type Maybe = Date | null;
type Perhaps = Date | undefined;
export class Task extends Model {
  a: Date = new Date("Monday, 1 Jan 2024");
  b: Date = new Date(Date.UTC(2020, 0));
  c: Date = new Date("2020 UTC");
  d: Date = /* Default */ new Date(0 /* Epoch */);
  e: Stamp;
  f: Maybe = null;
  g: null | Date;
  h: Perhaps;
  "with-dash": Date;
  size: Size = new Size("Small");
  list: Date[] = [new Date(5)];
}
export function clear(task: Task) {
  task.e = "2020-01-01";
  task.f = task.g = null;
  task.h = undefined;
  task.size = "Large";
  task.size = { Name: "Small" };
}
`;
    // Without the accessors, only what `clear` assigns is refused
    expect(build({ "task.model.ts": task })).toMatchObject({ diagnostics: "" });
    const { Task, clear } = await load("lib/task.model.js");
    const values = new Task();
    expect([values.a, values.b, values.c, values.d].map(at => at.getFullYear())).toEqual(
      [2024, 2020, 2020, 1970].map(year => expect.closeTo(year, -0.5))
    );
    clear(values);
    expect([values.e, values.f, values.g, values.h, values.size.v]).toEqual([
      new Date("2020-01-01"),
      null,
      null,
      undefined,
      { Name: "Small" }
    ]);
    for (const name of ["a", "b", "c", "d", "e", "f", "g", "h", "with-dash"]) {
      values[name] = "2020-01-01T00:00:00.000Z";
      expect(values[name], name).toEqual(new Date("2020-01-01"));
    }
    expect(values.list).toEqual([new Date(5)]);
  });

  it("reports a name that means nothing once, as tsc does", () => {
    const text = `${HEAD}export class Task extends Model {
  a: Date = new Missing();
  b: Date | Unknown;
  c: Date = Other.at;
}
`;
    const { diagnostics, tsc } = build({ "task.model.ts": text });
    expect(diagnostics).toBe(tsc);
    expect(tsc.match(/TS\d+/g)).toEqual(["TS2304", "TS2304", "TS2304"]);
  });

  it("refuses an attribute that cannot have its accessor", () => {
    const text = `${HEAD}const deco = (..._: any[]) => {};
class Target extends Model {}
export class Task extends Model {
  hidden: Hidden;
  odd: Odd;
  text: ModelLink<{ a: number }>;
  others: ModelRelated<string, Task>;
  @deco accessor kept: Date;
  accessor due: Date;
  link: ModelLink<Target>;
}
`;
    const reason = "The values assigned to '%' cannot be converted to its type:";
    const { diagnostics, tsc } = build({ "task.model.ts": text });
    expect(tsc).toBe("");
    expect(diagnostics.split("\n")).toEqual([
      `src/task.model.ts(5,3): error WQL9007: ${reason.replace("%", "hidden")} 'Secret' cannot be imported in this file`,
      `src/task.model.ts(6,3): error WQL9007: ${reason.replace("%", "odd")} 'Unlisted' cannot be imported in this file`,
      `src/task.model.ts(7,3): error WQL9007: ${reason.replace("%", "text")} the class 'ModelLink<{ a: number }>' links to is not known`,
      `src/task.model.ts(8,3): error WQL9007: ${reason.replace("%", "others")} the class 'ModelRelated<string, Task>' links to is not known`,
      `src/task.model.ts(9,18): error WQL9007: ${reason.replace("%", "kept")} remove 'accessor', which its decorators depend on`
    ]);
  });
});
