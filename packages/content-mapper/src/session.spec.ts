import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildMappedText, SpanMapKind } from "./spans.ts";
import { WarmSession } from "./session.ts";
import { DEFAULT_COERCIONS } from "./coercions.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "..", "test", "fixture");
const configFile = join(fixture, "tsconfig.json");
const userModel = join(fixture, "src", "user.model.ts");

describe("spans", () => {
  it("maps untouched regions verbatim and leaves insertions unmapped", () => {
    const original = "abcdef";
    const { text, mappings } = buildMappedText(original, [
      { start: 2, end: 4, text: "XYZ", source: "t" },
      { start: 6, end: 6, text: "!!", source: "t" }
    ]);
    expect(text).toBe("abXYZef!!");
    // leading verbatim, the replacement, trailing verbatim; the insertion is a gap
    expect(mappings[0]).toEqual([0, 2, 0, 2, SpanMapKind.Verbatim]);
    const verbatim = mappings.filter(m => m[4] === SpanMapKind.Verbatim);
    expect(verbatim.length).toBeGreaterThanOrEqual(2);
    // no mapping may describe the synthesised "!!"
    expect(mappings.some(m => m[0] === 7)).toBe(false);
  });

  it("keeps the identifier verbatim so rename stays edit-safe", () => {
    const original = "  createdAt: Date;";
    const { mappings } = buildMappedText(original, [
      { start: 0, end: original.length, text: "  get createdAt(): Date { return 1 as any; }", source: "t" }
    ]);
    const identifier = mappings.find(m => m[4] === SpanMapKind.Verbatim && m[3] === "createdAt".length);
    expect(identifier).toBeDefined();
    // equal length in both texts is what makes it safe to write back through
    expect(identifier![1]).toBe(identifier![3]);
    expect(original.substr(identifier![2], identifier![3])).toBe("createdAt");
  });

  it("returns the original text unchanged when there are no edits", () => {
    const original = "export class A {}\n";
    const { text, mappings } = buildMappedText(original, []);
    expect(text).toBe(original);
    expect(mappings).toEqual([[0, original.length, 0, original.length, SpanMapKind.Verbatim]]);
  });
});

describe("coercions", () => {
  it("declares Date as the widened setter type", () => {
    expect(DEFAULT_COERCIONS.Date.setterType).toBe("string | number | Date");
  });
});

describe("WarmSession", () => {
  it("resolves coercions through the checker and rewrites them", () => {
    const session = new WarmSession({
      configFile,
      cwd: fixture,
      storageModule: "./runtime.js",
      qlModule: "./runtime.js"
    });
    try {
      const original = readFileSync(userModel, "utf8");
      const out = session.transform(userModel, original);

      // builtin coercion: asymmetric accessor, narrow getter and wide setter
      expect(out.text).toContain("get createdAt(): Date");
      expect(out.text).toContain("set createdAt(value: string | number | Date)");

      // Alias resolution is the thing a syntactic mapper cannot do: `ManyToOne`
      // must resolve to ModelLink (accessor pair) and `OneToMany` to
      // ModelRelated (initializer), even though neither name appears in the
      // coercion registry.
      expect(out.text).toContain("get team()");
      expect(out.text).toContain("get reviewer()");
      expect(out.text).toMatch(/readonly memberships: OneToMany<Team> = new ModelRelated\(\)/);
      expect(out.text).toMatch(/readonly peers: ModelRelated<Team> = new ModelRelated\(\)/);

      // untouched members survive byte for byte
      expect(out.text).toContain("get slug(): string");
      expect(out.text).toContain('name: string = "";');

      // statics are never rewritten
      expect(out.text).toContain("static epoch: Date;");

      expect(out.editCount).toBeGreaterThan(0);
      expect(out.mappings.length).toBeGreaterThan(0);
      expect(session.fileCount).toBeGreaterThan(0);
    } finally {
      session.dispose();
    }
  });

  it("reports generator diagnostics without the severity the protocol does not carry", () => {
    const session = new WarmSession({
      configFile,
      cwd: fixture,
      storageModule: "./runtime.js",
      qlModule: "./runtime.js"
    });
    try {
      const sealedModel = join(fixture, "src", "sealed.model.ts");
      const out = session.transform(sealedModel, readFileSync(sealedModel, "utf8"));
      const warning = out.diagnostics.find(d => d.code === 9004);
      expect(warning).toBeDefined();
      expect(warning).not.toHaveProperty("severity");
      expect(Object.keys(warning!).sort()).toEqual(["code", "length", "messageText", "start"]);
    } finally {
      session.dispose();
    }
  });

  it("is idempotent, so generated source can be re-processed safely", () => {
    const session = new WarmSession({
      configFile,
      cwd: fixture,
      storageModule: "./runtime.js",
      qlModule: "./runtime.js"
    });
    try {
      const original = readFileSync(userModel, "utf8");
      const first = session.transform(userModel, original);
      const second = session.transform(userModel, first.text);
      expect(second.editCount).toBe(0);
      expect(second.text).toBe(first.text);
    } finally {
      session.dispose();
    }
  });

  it("sees unsaved buffer text, not what is on disk", () => {
    const session = new WarmSession({
      configFile,
      cwd: fixture,
      storageModule: "./runtime.js",
      qlModule: "./runtime.js"
    });
    try {
      const original = readFileSync(userModel, "utf8");
      session.transform(userModel, original);

      // A property that exists only in the editor buffer must still be coerced.
      const edited = original.replace("  createdAt: Date;", "  createdAt: Date;\n  deletedAt: Date;");
      const out = session.transform(userModel, edited);
      expect(out.text).toContain("get deletedAt(): Date");
      expect(out.timing.changed).toBe(true);

      // and an unchanged buffer must not force a snapshot refresh
      const cached = session.transform(userModel, edited);
      expect(cached.timing.changed).toBe(false);
    } finally {
      session.dispose();
    }
  });
});

describe("the files of the project on the disk", () => {
  /**
   * Write a project whose model has an attribute of a type declared in another file
   * @returns its directory and its files
   */
  function project() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "content-mapper-session-")));
    mkdirSync(join(dir, "src"));
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true, types: [], noEmit: true }, include: ["src"] })
    );
    writeFileSync(
      join(dir, "src", "runtime.ts"),
      `export const WEBDA_STORAGE: unique symbol = Symbol.for("webda.storage");
export class Model {
  [WEBDA_STORAGE]: Record<string, any> = {};
}
`
    );
    const types = join(dir, "src", "types.ts");
    const extra = join(dir, "src", "extra.ts");
    const model = join(dir, "src", "task.model.ts");
    writeFileSync(types, `export type Stamp = Date;\n`);
    writeFileSync(extra, `export const unused = 1;\n`);
    const text = `import { Model } from "./runtime.js";
import type { Stamp } from "./types.js";
export class Task extends Model {
  at!: Stamp;
}
`;
    writeFileSync(model, text);
    return { dir, types, extra, model, text, configFile: join(dir, "tsconfig.json") };
  }

  it("reads again a file that another process wrote", () => {
    const { dir, types, extra, model, text, configFile } = project();
    const session = new WarmSession({ configFile, cwd: dir, storageModule: "./runtime.js", diskCheckInterval: 0 });
    try {
      expect(session.transform(model, text).text).toContain("set at(value: string | number | Date)");
      expect(session.transform(model, text).timing.changed).toBe(false);

      // The type of the attribute is not a date any more: it has no accessor
      writeFileSync(types, `export type Stamp = string;\n`);
      const moved = session.transform(model, text);
      expect(moved.timing.changed).toBe(true);
      expect(moved.editCount).toBe(0);
      expect(session.transform(model, text).timing.changed).toBe(false);

      // A file that is gone is told too, and the text of the editor is read whatever the disk has
      unlinkSync(extra);
      writeFileSync(model, `export const replaced = true;\n`);
      writeFileSync(types, `export type Stamp = Date | null;\n`);
      const gone = session.transform(model, text);
      expect(gone.timing.changed).toBe(true);
      expect(gone.text).toContain("set at(value: string | number | Date | null)");
      expect(session.fileNames.some(file => file.endsWith("/extra.ts"))).toBe(false);
    } finally {
      session.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not ask the disk at each file of a build", () => {
    const { dir, types, model, text, configFile } = project();
    const options = { configFile, cwd: dir, storageModule: "./runtime.js" };
    // 200 ms by default
    new WarmSession(options).dispose();
    const session = new WarmSession({ ...options, diskCheckInterval: 60_000 });
    try {
      expect(session.transform(model, text).editCount).toBeGreaterThan(0);
      writeFileSync(types, `export type Stamp = string;\n`);
      const next = session.transform(model, text);
      expect(next.timing.changed).toBe(false);
      expect(next.editCount).toBeGreaterThan(0);
    } finally {
      session.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("model detection", () => {
  it("follows the base chain through generic intermediates", () => {
    // `DeepChild extends Owner extends AbstractOwner<T> extends UuidModel`.
    // Matching only the written base name, or walking base types without
    // re-resolving them through their symbol, stops at the generic link and
    // silently leaves the field uncoerced.
    const session = new WarmSession({
      configFile,
      cwd: fixture,
      storageModule: "./runtime.js",
      qlModule: "./runtime.js"
    });
    try {
      const file = join(fixture, "src", "deep.model.ts");
      const out = session.transform(file, readFileSync(file, "utf8"));
      expect(out.text).toContain("get seenAt(): Date");
      expect(out.text).toContain("set seenAt(value: string | number | Date)");
    } finally {
      session.dispose();
    }
  });
});

describe("constructor arguments and initialisers", () => {
  it("passes the type parameter's constraint, never the parameter itself", () => {
    // `new ModelLink(T)` compiles but throws ReferenceError at runtime, which is
    // what the emit-time transformer this replaces actually produces.
    const session = new WarmSession({
      configFile,
      cwd: fixture,
      storageModule: "./runtime.js",
      qlModule: "./runtime.js"
    });
    try {
      const file = join(fixture, "src", "generic.model.ts");
      const out = session.transform(file, readFileSync(file, "utf8"));
      expect(out.text).toContain("new ModelLink(Team)");
      expect(out.text).not.toMatch(/new ModelLink\(T\)/);

      // A target reachable only through `import type` would be erased at
      // emit, so the import is promoted to a value import — the module the
      // author chose — rather than the field being left uncoerced, which is
      // what shipped under TypeScript 6 only because its transformer
      // synthesised a monorepo-relative path instead.
      expect(out.text).toContain("new ModelLink(TypeOnlyTarget)");
      expect(out.text).toMatch(/import \{ TypeOnlyTarget \} from "\.\/typeonly\.model\.js"/);
      expect(out.text).not.toMatch(/import type \{ TypeOnlyTarget \}/);
    } finally {
      session.dispose();
    }
  });

  it("assigns an initialiser once, where the field was, instead of dropping it", () => {
    const session = new WarmSession({
      configFile,
      cwd: fixture,
      storageModule: "./runtime.js",
      qlModule: "./runtime.js"
    });
    try {
      const file = join(fixture, "src", "generic.model.ts");
      const out = session.transform(file, readFileSync(file, "utf8"));
      expect(out.text).toContain("get seenAt(): Date");
      // The author's default is stored when the instance is built, not returned by each read
      expect(out.text).toMatch(/get seenAt\(\): Date \{\s+return this\[WEBDA_STORAGE\]\["seenAt"\];\s+\}/);
      expect(out.text).toMatch(
        /#__webda_seenAt_initial:\s+undefined = void \(\(this as any\)\["seenAt"\] = \(\(\): Date => \{\s+return new Date\(0\);\s+\}\)\(\)\);/
      );
    } finally {
      session.dispose();
    }
  });
});
