import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Checker } from "typescript/sync";
import * as is from "typescript/ast/is";
import { openSession, type Session } from "../context.ts";
import { documentationOf } from "./jsdoc.ts";

/** Levels of a lattice, each reachable twice from the one above */
const DEPTH = 12;

/**
 * Interfaces declared twice over, both declarations extending the next level:
 * the paths down double at each level.
 * @param name - prefix of the types
 * @param heritage - heritage of the bottom class
 * @returns the source
 */
function lattice(name: string, heritage: string): string {
  const levels = Array.from({ length: DEPTH }, (_, level) => {
    const declaration = `export interface ${name}${level} extends ${name}${level + 1} {\n  zip: string;\n}\n`;
    return declaration + declaration;
  });
  return `${levels.join("")}export class ${name}${DEPTH} ${heritage} {\n  zip: string;\n}\nexport class ${name} implements ${name}0 {\n  zip: string;\n}`;
}

/** Shapes whose heritage leads back, or not, to the member being documented */
const SOURCE = `
export class Model {
  uuid: string;
}

export interface ThingData {
  /** Name from the data interface */
  name: string;
}
export interface Thing extends ThingData {}
export class Thing extends Model implements Thing {
  name: string;
  zip: string;
  get code(): string {
    return "";
  }
  set code(value: string) {}
}

export interface Plain {
  zip: string;
}
export class Plain extends Model implements Plain {
  zip: string;
}

export interface Described {
  zip: string;
}
export class Described extends Model implements Described {
  /** Zip from the class */
  zip: string;
}

export interface Listed {
  /** Zip from the merged interface */
  zip: string;
}
export class Listed extends Model implements Listed {
  zip: string;
}

export interface Extra {
  /** Zip from the second clause entry */
  zip: string;
}
export interface Both {}
export class Both implements Both, Extra {
  zip: string;
}

export interface Merged extends ThingData {}
export class Merged extends Model {
  name: string;
}

export interface Loop extends Widget {}
export class Widget extends Model implements Loop {
  zip: string;
}

export class Left implements Right {
  zip: string;
}
export class Right implements Left {
  zip: string;
}

export type Alias = Aliased & { other: string };
export class Aliased implements Alias {
  other: string;
  zip: string;
}

export class Box<T> implements Crate<T[]> {
  value: T;
}
export class Crate<T> implements Box<T[]> {
  value: T;
}

export interface Silent {
  zip: string;
  run(): void;
}
export interface Spoken {
  /** Zip that only a later entry documents */
  zip: string;
  /** Run that only a later entry documents */
  run(): void;
}
export class Accessors implements Silent, Spoken {
  get zip(): string {
    return "";
  }
  set zip(value: string) {}
  run() {}
}
export class SilentBase {
  zip: string;
}
export class BaseAccessors extends SilentBase implements Spoken {
  get zip(): string {
    return "";
  }
  set zip(value: string) {}
  run() {}
}
export class Overloads implements Silent, Spoken {
  zip: string;
  run(value: string): void;
  run(value: number): void;
  run(value?: any) {}
}
export interface Twice extends Silent {
  run(value: string): void;
}
export interface Twice extends Silent, Spoken {
  run(value: number): void;
}
export class Overloaded implements Twice {
  zip: string;
  run(value?: any) {}
}
export interface SameTwice extends Silent {
  zip: string;
}
export interface SameTwice extends Silent, Spoken {
  zip: string;
}
export class Siblings implements SameTwice {
  zip: string;
  run() {}
}
export class Mapped implements Record<"zip", string>, Spoken {
  zip: string;
  run() {}
}

export interface Root {
  /** Zip from the root interface */
  zip: string;
}
export interface Middle extends Root {}
export class Base implements Middle {
  zip: string;
}
export class Leaf extends Base {
  zip: string;
}
${lattice("Diamond", "")}
${lattice("Knot", "implements Knot0")}
`;

let dir: string;
let session: Session;

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "content-mapper-jsdoc-")));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { strict: false, types: [], module: "esnext", moduleResolution: "bundler", noEmit: true },
      include: ["src/**/*"]
    })
  );
  writeFileSync(join(dir, "src", "shapes.ts"), SOURCE);
  session = openSession(join(dir, "tsconfig.json"), dir);
});

afterAll(() => {
  session.dispose();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Document a member of a class of the source.
 * @param className - the class declaring or inheriting the member
 * @param member - the member name
 * @param used - checker the documentation is resolved with
 * @returns the documentation comment
 */
function docOf(className: string, member: string, used: Checker = session.ctx.checker): string {
  const { checker, project, sourceFiles } = session.ctx;
  const cls = sourceFiles[0].statements.find(node => is.isClassDeclaration(node) && node.name?.text === className);
  if (!cls || !is.isClassDeclaration(cls)) throw new Error(`class ${className} not found`);
  const type = checker.getDeclaredTypeOfSymbol(checker.getSymbolAtLocation(cls.name!)!);
  return documentationOf(checker.getPropertyOfType(type, member)!, used, project);
}

describe("documentationOf on a model that implements its own merged interface", () => {
  it("leaves an undocumented field without a description", () => {
    expect(docOf("Thing", "zip")).toBe("");
    expect(docOf("Thing", "code")).toBe("");
    expect(docOf("Plain", "zip")).toBe("");
  });

  it("inherits from what the merged interface extends", () => {
    expect(docOf("Thing", "name")).toBe("Name from the data interface");
  });

  it("goes on to the next implemented type", () => {
    expect(docOf("Both", "zip")).toBe("Zip from the second clause entry");
  });

  it("keeps the comment of a documented field", () => {
    expect(docOf("Described", "zip")).toBe("Zip from the class");
    expect(docOf("Listed", "zip")).toBe("Zip from the merged interface");
  });

  it("does not inherit through a merged interface the class does not implement", () => {
    expect(docOf("Merged", "name")).toBe("");
  });
});

describe("documentationOf on an indirect cycle", () => {
  it("stops on an interface that extends its implementer", () => {
    expect(docOf("Widget", "zip")).toBe("");
  });

  it("stops on classes that implement each other", () => {
    expect(docOf("Left", "zip")).toBe("");
    expect(docOf("Right", "zip")).toBe("");
  });

  it("stops on an implemented type without a symbol", () => {
    expect(docOf("Aliased", "zip")).toBe("");
  });

  it("stops on generic classes that implement ever larger instances of each other", () => {
    expect(docOf("Box", "value")).toBe("");
  });
});

describe("documentationOf on a chain without a cycle", () => {
  it("inherits through classes and interfaces", () => {
    expect(docOf("Base", "zip")).toBe("Zip from the root interface");
    expect(docOf("Leaf", "zip")).toBe("Zip from the root interface");
  });
});

/** Heritage without a cycle: the expected values are those of the lookup before it detected cycles */
describe("documentationOf on a member declared more than once", () => {
  it("stops at the first implemented type holding the member", () => {
    expect(docOf("Accessors", "zip")).toBe("");
    expect(docOf("BaseAccessors", "zip")).toBe("");
    expect(docOf("Overloads", "run")).toBe("");
    expect(docOf("Overloaded", "run")).toBe("");
    expect(docOf("Overloads", "zip")).toBe("");
    expect(docOf("Siblings", "zip")).toBe("");
    expect(docOf("Mapped", "zip")).toBe("");
  });

  it("goes on past an implemented type without the member", () => {
    expect(docOf("BaseAccessors", "run")).toBe("Run that only a later entry documents");
  });
});

describe("documentationOf on a lattice", () => {
  it.each(["Diamond", "Knot"])("looks each member of %s up once", name => {
    let lookups = 0;
    const counting: Checker = Object.create(session.ctx.checker);
    Object.defineProperty(counting, "getPropertyOfType", {
      /**
       * Count the lookup, then answer it
       * @param args - the query arguments
       * @returns the checker's answer
       */
      value: (...args: Parameters<Checker["getPropertyOfType"]>) => {
        lookups++;
        return session.ctx.checker.getPropertyOfType(...args);
      }
    });
    expect(docOf(name, "zip", counting)).toBe("");
    expect(lookups).toBeLessThan(5 * DEPTH);
  });
});
