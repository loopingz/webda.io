import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findTscBinary } from "./patch-tsc.ts";
import { emitProject } from "./schema/worker.ts";
import { runTwoPass } from "./twopass.ts";

/** Stand-ins with one type of each kind an accessor is generated for */
const RUNTIME = `
export const WEBDA_STORAGE: unique symbol = Symbol.for("webda.storage");
export class Model {
  [WEBDA_STORAGE]: Record<string, any> = {};
  toJSON(): any { return this; }
}
export class ServiceParameters {
  protected __storage: Record<string, any> = {};
  constructor() { Object.defineProperty(this, "__storage", { enumerable: false }); }
  toJSON(): any { return { ...this, ...this.__storage }; }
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

  it("warns about a #private member of a model, and marks the toJSON it generates", async () => {
    write(
      "src/vault.model.ts",
      `${HEAD}export class Vault extends Model {
  #opened = 0;
  due: Date;
  #open() { return ++this.#opened; }
  open() { return this.#open(); }
}
export class Own extends Model {
  due: Date;
  toJSON(): any { return { due: 1 }; }
}
export class Plain {
  #kept = 1;
  kept() { return this.#kept; }
}
`
    );
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "es2022",
          module: "nodenext",
          strict: true,
          strictPropertyInitialization: false,
          types: [],
          rootDir: "src",
          outDir: "lib"
        },
        include: ["src"]
      })
    );
    const report = emitProject(join(dir, "tsconfig.json"), join(dir, "src"), { storageModule: "./runtime.js" });
    expect(report.diagnostics).toBe("");
    const said = "the methods that use it cannot run on the editable form of the model";
    expect(report.warnings.map(warning => warning.split(said)[0])).toEqual([
      "src/vault.model.ts(3,3): warning WQL9008: '#opened' is a #private member: ",
      "src/vault.model.ts(5,3): warning WQL9008: '#open' is a #private member: "
    ]);
    const { Vault, Own } = await load("lib/vault.model.js");
    const generated = Symbol.for("webda.generated");
    expect(Vault.prototype.toJSON[generated]).toBe(true);
    expect(Object.keys(Vault.prototype.toJSON)).toEqual([]);
    expect(Own.prototype.toJSON[generated]).toBeUndefined();
    expect(new Vault().open()).toBe(1);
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

  const STRICT = {
    noUncheckedIndexedAccess: true,
    noUnusedParameters: true,
    noUnusedLocals: true,
    exactOptionalPropertyTypes: true,
    noImplicitReturns: true,
    noPropertyAccessFromIndexSignature: true
  };

  it.each([
    ["standard", {}],
    ["standard, isolated", { isolatedDeclarations: true }],
    ["legacy", { experimentalDecorators: true }],
    ["legacy with metadata", { experimentalDecorators: true, emitDecoratorMetadata: true }],
    ["legacy, isolated", { experimentalDecorators: true, isolatedDeclarations: true }]
  ])("builds with the strictest options: %s", async (_name, options) => {
    const legacy = "experimentalDecorators" in options;
    const decorators = legacy
      ? `export function keyed<T, K extends keyof T>(_target: T, _key: K): void {}
export function named(_target: { at?: Date }, _key: "at"): void {}
export function any(..._args: any[]): any {}`
      : `export function keyed<T, V>(_: undefined, _context: ClassFieldDecoratorContext<T, V>): void {}
export function named(_: undefined, _context: ClassFieldDecoratorContext<object, Date> & { name: "at"; static: false }): void {}
export function any(..._args: any[]): any {}`;
    const base = `${HEAD.replace(/\{.*\}/, "{ Model, ModelLink, ServiceParameters, Size }")}import { any, keyed, named } from "./decorators.js";
export class Target extends Model {}
export class Base extends Model {
  @keyed first: Date;
  readonly second: Date;
  override toJSON(): any { return super.toJSON(); }
  start(): Date { return new Date(3); }
}
export class Task<T extends object = object> extends Base {
  @keyed @named at: Date = new Date(1);
  @keyed readonly fixed: Date;
  readonly plain: Date;
  readonly parent: Date = super.start();
  @any private hidden?: Date;
  @any private readonly kept: Date = new Date(4);
  @keyed size?: Size;
  @keyed readonly link: ModelLink<Target>;
  @any override first: Date = new Date(5);
  override readonly second: Date = new Date(6);
  data?: T;
  constructor(at?: Date) {
    super();
    if (at) ${"isolatedDeclarations" in options && legacy ? "this.plain = at" : "this.plain = this.fixed = at"};
  }
  all(): (Date | undefined)[] { return [this.hidden, this.kept]; }
  override toJSON(): any { return super.toJSON(); }
}
export class Params extends ServiceParameters {
  @keyed at: Date;
  @any readonly fixed: Date = new Date(7);
  override toJSON(): any { return super.toJSON(); }
}
`;
    const files = { "decorators.ts": decorators, "task.model.ts": base };
    if ("isolatedDeclarations" in options) {
      // The stand-ins have members with a computed name, as a package can but not the project
      build({});
      write("src/runtime.d.ts", read("lib/runtime.d.ts"));
      rmSync(join(dir, "src/runtime.ts"));
    }
    expect(build(files, { ...STRICT, noImplicitOverride: true, ...options })).toEqual({ diagnostics: "", tsc: "" });
    const { Task, Params } = await load("lib/task.model.js");
    const task = new Task(new Date(2));
    expect(task.plain).toEqual(new Date(2));
    expect([task.at, task.parent, task.first, task.second]).toEqual([1, 3, 5, 6].map(time => new Date(time)));
    expect(task.all()).toEqual([undefined, new Date(4)]);
    const params = new Params();
    expect(params.fixed).toEqual(new Date(7));
    for (const name of ["at", "fixed", "plain", "parent", "hidden", "kept", "first", "second"]) {
      task[name] = "2020-01-01";
      expect(task[name], name).toEqual(new Date("2020-01-01"));
    }
    task.link = "key";
    expect(task.link.key).toBe("key");
    params.at = params.fixed = "2020-01-01";
    expect([params.at, params.fixed]).toEqual(Array(2).fill(new Date("2020-01-01")));
    expect(Object.keys(task)).toEqual(Object.keys(new Task()));
    expect(Reflect.ownKeys(task).filter(key => typeof key === "string" && key !== "data")).toEqual([]);
  });

  it.each([true, false])("stores an initial value once, where it is declared (define: %s)", async define => {
    const task = `import { Model, ServiceParameters, Size } from "./runtime.js";
export const log: string[] = [];
const now = (name: string) => { log.push(name); return new Date(log.length); };
export class Task extends Model {
  before = log.push("before");
  created: Date = now("created");
  deleted: Date | null = now("deleted");
  maybe?: Date = now("maybe");
  size: Size = new Size("Small");
  "with-dash": Date = now("with-dash");
  with_dash: Date = new Date(0);
  after = log.push("after");
}
export class Sub extends Task {
  override created: Date = now("sub");
}
export class Params extends ServiceParameters {
  at: Date = now("params");
}
`;
    const options = { useDefineForClassFields: define, noUnusedLocals: true, noImplicitOverride: true };
    expect(build({ "task.model.ts": task }, options)).toEqual({ diagnostics: "", tsc: "" });
    const { Task, Sub, Params, log } = await load("lib/task.model.js");
    const values = new Task();
    // Evaluated as the fields around it are, and not again by a read
    expect(log).toEqual(["before", "created", "deleted", "maybe", "with-dash", "after"]);
    expect(values.created).toBe(values.created);
    expect(values.created).toEqual(new Date(2));
    expect(log).toHaveLength(6);
    // Stored without having been read
    expect(JSON.parse(JSON.stringify(new Task()))).toMatchObject({
      created: new Date(8).toISOString(),
      deleted: new Date(9).toISOString(),
      maybe: new Date(10).toISOString(),
      size: { v: "Small" },
      "with-dash": new Date(11).toISOString()
    });
    // What is assigned replaces it, an empty value too
    values.deleted = null;
    values.maybe = undefined;
    values.created = "2020-01-01";
    expect([values.deleted, values.maybe, values.created]).toEqual([null, undefined, new Date("2020-01-01")]);
    expect(Reflect.ownKeys(values).map(String).sort()).toEqual(["Symbol(webda.storage)", "after", "before"]);
    expect(values.with_dash).toEqual(new Date(0));
    log.length = 0;
    expect(new Sub().created).toEqual(new Date(7));
    expect(log).toEqual(["before", "created", "deleted", "maybe", "with-dash", "after", "sub"]);
    const params = new Params();
    expect(params.at).toBe(params.at);
    expect(params.toJSON()).toEqual({ at: params.at });
  });

  it("converts what is assigned to a nullable relation", async () => {
    const task = `${HEAD}export class Target extends Model {}
type Maybe<T> = ModelLink<T> | null;
type Targets = OneToMany<Target>;
export class Task extends Model {
  readonly named: Targets;
  author: ModelLink<Target> | null;
  editor: undefined | (ModelLink<Target>);
  reviewer: Maybe<Target>;
  links: ModelLinksAny | null;
  readonly others: OneToMany<Target> | null;
}
export function assign(task: Task) {
  task.author = task.editor = task.reviewer = "key";
  task.links = ["one"];
}
export function clear(task: Task) {
  task.author = task.reviewer = task.links = null;
  task.editor = undefined;
}
`;
    expect(build({ "task.model.ts": task })).toMatchObject({ diagnostics: "" });
    const { Task, Target, assign, clear } = await load("lib/task.model.js");
    const { ModelLink, ModelLinksAny, ModelRelated } = await load("lib/runtime.js");
    const values = new Task();
    assign(values);
    for (const name of ["author", "editor", "reviewer"]) {
      expect(values[name], name).toBeInstanceOf(ModelLink);
      expect(values[name], name).toMatchObject({ model: Target, key: "key" });
    }
    expect(values.links).toBeInstanceOf(ModelLinksAny);
    expect(values.links.toJSON()).toEqual(["one"]);
    expect(values.others).toBeInstanceOf(ModelRelated);
    expect(values.others).toMatchObject({ target: Target, owner: values });
    expect(values.named).toMatchObject({ target: Target, owner: values });
    clear(values);
    expect([values.author, values.editor, values.reviewer]).toEqual([null, undefined, null]);

    const mixed = `${HEAD}export class Target extends Model {}
export class Other extends Model {}
export class Task extends Model {
  either: ModelLink<Target> | ModelLink<Other>;
  text: ModelLink<Target> | string;
  plain: string | number | null;
  at = new Date();
  size = new Size("Small");
  link = new ModelLink(Target);
  count = 0;
  label = "text";
  list = [new Date()];
}
`;
    const reason = "The values assigned to '%' cannot be converted to its type:";
    const hint =
      "has a relation among other types, declare the attribute with the relation alone, '| null' and '| undefined' apart";
    const failed = build({ "task.model.ts": mixed });
    expect(failed.tsc).toBe("");
    expect(failed.diagnostics.split("\n")).toEqual([
      `src/task.model.ts(5,3): error WQL9007: ${reason.replace("%", "either")} 'ModelLink<Target> | ModelLink<Other>' ${hint}`,
      `src/task.model.ts(6,3): error WQL9007: ${reason.replace("%", "text")} 'ModelLink<Target> | string' ${hint}`,
      // Without a declared type, nothing says what the attribute accepts
      `src/task.model.ts(8,3): error WQL9007: ${reason.replace("%", "at")} declare it, 'at: Date'`,
      `src/task.model.ts(9,3): error WQL9007: ${reason.replace("%", "size")} declare it, 'size: Size'`,
      `src/task.model.ts(10,3): error WQL9007: ${reason.replace("%", "link")} declare it, 'link: ModelLink<Target>'`
    ]);
  });

  it("imports the storage key of a file that names it in a comment or imports its type", async () => {
    const commented = `import { Model } from "./runtime.js";
// The values are kept under WEBDA_STORAGE
export class Task extends Model {
  at: Date;
}
`;
    const typed = `import { Model } from "./runtime.js";
import type { WEBDA_STORAGE } from "./runtime.js";
export type Key = typeof WEBDA_STORAGE;
export class Other extends Model {
  at: Date;
}
`;
    expect(build({ "task.model.ts": commented, "other.model.ts": typed })).toEqual({ diagnostics: "", tsc: "" });
    const { Task } = await load("lib/task.model.js");
    const { Other } = await load("lib/other.model.js");
    for (const values of [new Task(), new Other()]) {
      values.at = "2020-01-01";
      expect(values.toJSON()).toEqual({ at: new Date("2020-01-01") });
    }
  });

  it("leaves nothing of what it generates in the declarations", () => {
    const task = `${HEAD}const deco = (..._: any[]): any => {};
export class Task extends Model {
  @deco at: Date;
  @deco readonly fixed: Date;
}
`;
    expect(build({ "task.model.ts": task })).toEqual({ diagnostics: "", tsc: "" });
    expect(read("lib/task.model.d.ts").replace(/\s+/g, " ")).toContain(
      "class Task extends Model { get at(): Date; set at(value: string | number | Date); readonly fixed: Date;"
    );
  });

  it.each([true, false])("evaluates an initial value that uses super (define: %s)", async useDefineForClassFields => {
    const task = `${HEAD}const deco = (..._: any[]): any => {};
export class Base extends Model {
  offset = 5;
  start(days = 0) { return new Date(this.offset + days); }
}
export class Task<T = object> extends Base {
  readonly at: Date = super.start();
  @deco readonly due: Date = super.start(1);
  end: Date = super.start(2);
  override start() { return new Date(0); }
}
`;
    expect(build({ "task.model.ts": task }, { useDefineForClassFields })).toEqual({ diagnostics: "", tsc: "" });
    for (const out of ["lib", "tsc"]) {
      const { Task } = await load(`${out}/task.model.js`);
      const values = new Task();
      expect([values.at, values.due, values.end], out).toEqual([5, 6, 7].map(time => new Date(time)));
    }
    const wrong = `${HEAD}export class Task extends Model { readonly at: Date = super.missing(); }`;
    const failed = build({ "task.model.ts": wrong }, { useDefineForClassFields });
    expect(failed.tsc).toContain("TS2339");
    expect(failed.diagnostics).toBe(failed.tsc);
  });

  it.each([true, false])("runs the decorators in the order of the fields (define: %s)", async define => {
    const task = `${HEAD}export const log: string[] = [];
const show = (value: any) => (value instanceof Date ? value.getTime() : value);
/** Record what the instance holds when the attribute is initialised */
const id = (_: undefined, context: any): any => {
  log.push("apply " + context.name);
  context.addInitializer(function (this: any) {
    log.push(["added", context.name, this.before, this.after, show(this[context.name])].join());
  });
  return function (this: any, value: any) {
    log.push(["init", context.name, this.before, this.after, show(value)].join());
    return value;
  };
};
const plus = (days: number) => (_: undefined, _context: any) => (value: Date) => new Date(value.getTime() + days);
export class Base extends Model {
  @id at: Date = this.compute(1);
  handler = () => 1;
  compute(days: number) { return new Date(days); }
  super() { return new Date(40); }
}
export class Task extends Base {
  @id early: Date = this.compute(1);
  before = 10;
  @id readonly middle: Date = this.compute(2);
  @id title = "text";
  @id private hidden: Date = super.super();
  after = 1000;
  copy = this.late;
  @id @plus(3) late: Date = this.compute(this.middle.getTime());
  copied: Date = this.late;
  named = () => 1;
  constructor(readonly param = 5) { super(); log.push("constructor " + show(this.late) + show(this.hidden)); }
  override compute(days: number) { return new Date(days + (this.before ?? 0) + (this.after ?? 0)); }
}
export class Param extends Model {
  @id at: Date = new Date(this.offset());
  constructor(private before = 7) { super(); }
  offset() { return this.before ?? 0; }
}
export class Params extends ServiceParameters {
  before = 3;
  @id at: Date = new Date(this.before);
}
export const run = () => {
  const task = new Task();
  log.push([show(task.early), show(task.middle), show(task.late), show(task.copied), task.named.name, task.handler.name].join());
  log.push(String(show(new Param().at)));
  log.push(String(show(new Params().at)));
  return log;
};
`.replace("copy = this.late;", "copy = (this as any).none;");
    expect(build({ "task.model.ts": task }, { useDefineForClassFields: define })).toEqual({ diagnostics: "", tsc: "" });
    const built = (await load("lib/task.model.js")).run();
    const plain = (await load("tsc/task.model.js")).run();
    expect(plain).toHaveLength(28);
    expect(built).toEqual(plain);
  });

  it("replaces the value and the visibility of an attribute declared again", async () => {
    const task = `${HEAD}type Context = ClassFieldDecoratorContext<any, any>;
const hide = (_: undefined, context: Context) =>
  context.addInitializer(function (this: any) {
    Object.defineProperty(this, context.name, { enumerable: false, configurable: true, writable: true });
  });
const id = (_: undefined, _context: Context) => (value: any) => value;
export class Base extends Model {
  @hide at: Date;
  @hide @id due: Date = new Date(1);
  @id end: Date = new Date(1);
  @hide kept: Date;
}
export class Task extends Base {
  // @ts-ignore TypeScript asks for an initial value
  override at: Date;
  override due: Date = new Date(2);
  override end: Date = new Date(3);
}
export class Again extends Base {
  @hide override end: Date = new Date(4);
}
`;
    expect(build({ "task.model.ts": task })).toEqual({ diagnostics: "", tsc: "" });
    const shown = async (out: string) => {
      const { Base, Task, Again } = await load(`${out}/task.model.js`);
      return [Base, Task, Again].map(type => {
        const values = new type();
        const read = [values.due, values.end];
        values.at = values.due = values.end = values.kept = new Date(9);
        return [read, Object.keys(JSON.parse(JSON.stringify(values))).sort()];
      });
    };
    const built = await shown("lib");
    expect(built).toEqual(await shown("tsc"));
    expect(built).toEqual([
      [[new Date(1), new Date(1)], ["end"]],
      [
        [new Date(2), new Date(3)],
        ["at", "due", "end"]
      ],
      [[new Date(1), new Date(4)], []]
    ]);
  });

  it("accepts a type read from a namespace, as that of a value", async () => {
    const types = `export namespace Units { export interface Length { meters: number } }
export class Format {
  /** @WebdaAutoSetter */
  constructor(public v: Intl.NumberFormat | Clock.Timeout) {}
}
export class Meters {
  /** @WebdaAutoSetter */
  constructor(public v: Units.Length) {}
}
`;
    const global = `declare namespace Clock { interface Timeout { ref(): this } }`;
    const task = `import { Model } from "./runtime.js";
import { Format, Meters } from "./types.js";
export class Task extends Model {
  format: Format;
  length: Meters;
}
export const task = new Task();
`;
    const files = { "clock.d.ts": global, "types.ts": types, "task.model.ts": task };
    expect(build(files)).toEqual({ diagnostics: "", tsc: "" });
    const { task: values } = await load("lib/task.model.js");
    values.format = values.length = { meters: 1 };
    expect([values.format.v, values.length.v]).toEqual([{ meters: 1 }, { meters: 1 }]);
  });

  it("declares again an attribute that is read-only in the base class", async () => {
    const task = `${HEAD}export abstract class Base extends Model {
  readonly first: Date = new Date(1);
  readonly second: Date = new Date(2);
  readonly third: Date = new Date(3);
  end: Date = new Date(4);
  abstract readonly shape: Date;
  constructor() { super(); this.first = new Date(5); }
}
export class Task extends Base {
  override readonly first: Date = new Date(11);
  override second: Date = new Date(12);
  override readonly end: Date = new Date(14);
  override readonly shape: Date = new Date(15);
  constructor() { super(); this.first = new Date(16); this.shape = new Date(17); }
}
export class Last extends Task {
  override readonly end: Date = new Date(24);
}
`;
    expect(build({ "task.model.ts": task })).toEqual({ diagnostics: "", tsc: "" });
    const { Task, Last } = await load("lib/task.model.js");
    const times = (values: any) => ["first", "second", "third", "end", "shape"].map(name => values[name].getTime());
    expect([times(new Task()), times(new Last())]).toEqual([
      [16, 12, 3, 14, 17],
      [16, 12, 3, 24, 17]
    ]);
    const values = new Task();
    for (const name of ["first", "second", "end", "shape"]) {
      values[name] = "2020-01-01";
      expect(values[name], name).toEqual(new Date("2020-01-01"));
    }
  });

  // What each kind of class with accessors keeps its values in
  const KINDS = {
    model: "extends Model",
    parameters: "extends ServiceParameters",
    // With `accessorsForAll`, such as the implementation of a behavior
    other: "extends Holder"
  };
  const combinations = Object.keys(KINDS).flatMap(kind =>
    ["es2020", "es2022"].flatMap(target => [true, false].map(define => ({ kind, target, define })))
  );
  it.each(combinations)("adds nothing to an instance: $kind, $target, define $define", async options => {
    const { kind, target, define } = options;
    const heritage = KINDS[kind as keyof typeof KINDS];
    const classOf = (name: string, decorator: string) =>
      `export class ${name} ${heritage} {
  first = 1;
  ${decorator} at?: Date;
  ${decorator} readonly due: Date = new Date(1);
  x = "1";
}`;
    const task = `${HEAD.replace("{ Hidden", "{ WEBDA_STORAGE, Hidden")}
class Holder {
  [WEBDA_STORAGE]: Record<string, any> = {};
  toJSON(): any { return this; }
}
const keep = (_: undefined, _context: any) => {};
const same = (_: undefined, _context: any) => (value: any) => value;
const hide = (_: undefined, context: any) =>
  context.addInitializer(function (this: any) {
    Object.defineProperty(this, context.name, { enumerable: false, configurable: true, writable: true });
  });
${classOf("Plain", "")}
${classOf("Kept", "@keep")}
${classOf("Same", "@same")}
${classOf("Shy", "@hide")}
`;
    write("src/task.model.ts", task);
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target,
          useDefineForClassFields: define,
          lib: ["es2022", "esnext.decorators"],
          module: "nodenext",
          strict: true,
          types: [],
          rootDir: "src",
          outDir: "lib"
        },
        include: ["src"]
      })
    );
    const { diagnostics, emitted } = runTwoPass({
      configFile: join(dir, "tsconfig.json"),
      rootDir: join(dir, "src"),
      storageModule: "./runtime.js",
      accessorsForAll: true,
      emit: true
    });
    expect(diagnostics).toEqual([]);
    for (const [file, text] of emitted) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    const built = await load("lib/task.model.js");
    const seen = (name: string) => {
      const values = new built[name]();
      const stored = Object.getOwnPropertyDescriptor(values, "__storage");
      values.at = "2020-01-01";
      const inherited: string[] = [];
      for (const key in values) inherited.push(key);
      return {
        keys: Object.keys(values),
        spread: Object.keys({ ...values }),
        inherited,
        own: Reflect.ownKeys(values).map(String),
        json: JSON.parse(JSON.stringify(values)),
        stored: stored && [stored.enumerable, stored.writable, stored.configurable]
      };
    };
    const storage = kind === "parameters" ? "__storage" : "Symbol(webda.storage)";
    const at = "2020-01-01T00:00:00.000Z";
    const due = "1970-01-01T00:00:00.001Z";
    const plain = {
      keys: ["first", "x"],
      spread: ["first", "x"],
      inherited: ["first", "x"],
      // The initial value of `due` is stored as an assigned one is
      json: { first: 1, x: "1", at, due },
      stored: kind === "parameters" ? [false, true, true] : undefined
    };
    expect(seen("Plain")).toEqual({ ...plain, own: expect.arrayContaining([storage, "first", "x"]) });
    expect(seen("Plain").own).toHaveLength(3);
    expect(seen("Kept")).toEqual(seen("Plain"));
    expect(seen("Same")).toEqual(seen("Plain"));
    expect(seen("Shy")).toEqual({ ...seen("Plain"), json: { first: 1, x: "1" } });
  });

  it.each(["\n", "\r\n"])("reports an error next to a decorated attribute, at its position (%j)", eol => {
    const task = `${HEAD}const deco = (..._: any[]): any => {};
export class Task extends Model {
  @deco private h?: Date; next: number = "s"; @deco i: Date; more: number = "s";
  @deco j: Date; /* after */ @deco readonly k: Date = "s"; last = this.missing1;
  end = this.missing2;
}
`.replaceAll("\n", eol);
    const { diagnostics, tsc } = build({ "task.model.ts": task });
    const errors = (output: string) => output.split("\n").sort();
    expect(errors(tsc)).toHaveLength(5);
    expect(errors(diagnostics)).toEqual(errors(tsc));
  });
});
