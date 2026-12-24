import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as is from "typescript/ast/is";
import { openSession, type Session } from "../context.ts";
import { documentationOf } from "./jsdoc.ts";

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
 * @returns the documentation comment
 */
function docOf(className: string, member: string): string {
  const { checker, project, sourceFiles } = session.ctx;
  const cls = sourceFiles[0].statements.find(node => is.isClassDeclaration(node) && node.name?.text === className);
  if (!cls || !is.isClassDeclaration(cls)) throw new Error(`class ${className} not found`);
  const type = checker.getDeclaredTypeOfSymbol(checker.getSymbolAtLocation(cls.name!)!);
  return documentationOf(checker.getPropertyOfType(type, member)!, checker, project);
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
