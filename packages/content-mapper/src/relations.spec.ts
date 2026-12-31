import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyntaxKind } from "typescript/ast";
import * as is from "typescript/ast/is";
import { describe, expect, it } from "vitest";
import { openSession } from "./context.ts";
import {
  backfillRelations,
  literalNamesOf,
  nestedRelationOf,
  resolveRelation,
  type PolicyRelations
} from "./relations.ts";

describe("resolveRelation", () => {
  it("keeps the written name when it resolves to no relation type", () => {
    const checker = { getSymbolAtLocation: () => undefined };
    const typeNode = { kind: SyntaxKind.TypeReference, typeName: { kind: SyntaxKind.Identifier, text: "Binary" } };
    const plain = { type: "Binary", contains: false, relation: false, node: typeNode, typeArguments: [] };
    expect(resolveRelation({ checker } as any, typeNode)).toEqual(plain);
    // A symbol without declarations
    checker.getSymbolAtLocation = () => ({ flags: 0 }) as any;
    expect(resolveRelation({ checker } as any, typeNode)).toEqual(plain);
    // A symbol the checker cannot resolve
    checker.getSymbolAtLocation = () => {
      throw new Error("unresolvable");
    };
    expect(resolveRelation({ checker } as any, typeNode)).toEqual(plain);
  });
});

describe("relation types are the ones of @webda/models", () => {
  /**
   * Read the attributes of the `Post` model of an application
   * @param source - the source of its model file
   * @param read - receives the analysis context and the type node of each attribute
   */
  function withPost(source: string, read: (ctx: any, types: Record<string, any>) => void): void {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "content-mapper-relations-")));
    try {
      const models = join(dir, "node_modules", "@webda", "models");
      mkdirSync(models, { recursive: true });
      mkdirSync(join(dir, "src"));
      writeFileSync(join(models, "package.json"), JSON.stringify({ name: "@webda/models", types: "index.d.ts" }));
      writeFileSync(
        join(models, "index.d.ts"),
        `export class Model {}\n` +
          `export class ModelLink<T> { target?: T }\n` +
          `export class ModelParent<T> { target?: T }\n` +
          `export class ModelLinksArray<T, K = object> { items?: (T & K)[] }\n` +
          `export type BelongTo<T> = ModelParent<T>;\n` +
          `export type Contains<T> = ModelLinksArray<T>;\n`
      );
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "relations-app", type: "module" }));
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { module: "nodenext", moduleResolution: "nodenext", strict: false, noEmit: true, types: [] },
          include: ["src/**/*"]
        })
      );
      writeFileSync(join(dir, "src", "post.model.ts"), source);
      writeFileSync(join(dir, "src", "local.ts"), `export interface ModelParent<T> { up: T }\n`);
      const session = openSession(join(dir, "tsconfig.json"), dir);
      try {
        const file = session.ctx.sourceFiles.find(f => f.fileName.endsWith("post.model.ts"))!;
        const post: any = file.statements.find(s => is.isClassDeclaration(s) && (s as any).name?.text === "Post");
        const types: Record<string, any> = {};
        for (const member of post.members) types[member.name.text] = member.type;
        read(session.ctx, types);
      } finally {
        session.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("reads a relation type imported under another name", () => {
    withPost(
      `import { Model, ModelLink as Link, BelongTo as Owner, Contains as Holds } from "@webda/models";\n` +
        `import * as models from "@webda/models";\n` +
        `type Maybe<T> = Link<T> | null;\n` +
        `export class User extends Model {}\n` +
        `export class Post extends Model {\n` +
        `  author: Link<User>;\n` +
        `  blog: Owner<User>;\n` +
        `  editors: Holds<User>;\n` +
        `  reviewer: models.ModelLink<User>;\n` +
        `  reader: Maybe<User>;\n` +
        `  readers: Link<User>[];\n` +
        `}\n`,
      (ctx, types) => {
        const read = (name: string) => {
          const { type, contains, relation, typeArguments } = resolveRelation(ctx, types[name]);
          return { type, contains, relation, model: typeArguments[0]?.typeName?.text };
        };
        expect(read("author")).toEqual({ type: "ModelLink", contains: false, relation: true, model: "User" });
        expect(read("blog")).toEqual({ type: "ModelParent", contains: false, relation: true, model: "User" });
        expect(read("editors")).toEqual({ type: "ModelLinksArray", contains: true, relation: true, model: "User" });
        expect(read("reviewer")).toEqual({ type: "ModelLink", contains: false, relation: true, model: "User" });
        expect(read("reader")).toEqual({ type: "ModelLink", contains: false, relation: true, model: "User" });
        // Not a relation, and reported as holding one under the name it is written with
        expect(read("readers").relation).toBe(false);
        expect(nestedRelationOf(ctx, types.readers)).toBe("Link");
      }
    );
  });

  it("does not read another type that has the name of a relation type", () => {
    withPost(
      `import { Model, ModelLink as Reference } from "@webda/models";\n` +
        `import type { ModelParent } from "./local.js";\n` +
        `import type { ModelLinksMap } from "./missing.js";\n` +
        `export class User extends Model {}\n` +
        `class ModelLink<T> { cached?: T }\n` +
        `interface ModelLinksArray<T> { list: T[] }\n` +
        `type BelongTo<T> = { owner: T };\n` +
        `type Contains<T> = Reference<T>;\n` +
        `export class Post extends Model {\n` +
        `  cache: ModelLink<User>;\n` +
        `  list: ModelLinksArray<User>;\n` +
        `  owner: BelongTo<User>;\n` +
        `  parent: ModelParent<User>;\n` +
        `  caches: ModelLink<User>[];\n` +
        `  author: Contains<User>;\n` +
        `  unknown: ModelLinksMap<User>;\n` +
        `}\n`,
      (ctx, types) => {
        for (const name of ["cache", "list", "owner", "parent"]) {
          expect(resolveRelation(ctx, types[name]).relation, name).toBe(false);
          expect(nestedRelationOf(ctx, types[name]), name).toBeUndefined();
        }
        expect(nestedRelationOf(ctx, types.caches)).toBeUndefined();
        // An alias of the application named as a relation alias is followed to what it stands for
        const author = resolveRelation(ctx, types.author);
        expect([author.type, author.relation, author.contains]).toEqual(["ModelLink", true, false]);
        // A type the program does not have is read as it is written: the build reports the import
        expect(resolveRelation(ctx, types.unknown).type).toBe("ModelLinksMap");
        expect(resolveRelation(ctx, types.unknown).relation).toBe(true);
      }
    );
  });
});

describe("nestedRelationOf", () => {
  it("stops on a type nested too deep and reads a qualified name", () => {
    const reference = { kind: SyntaxKind.TypeReference, typeName: { kind: SyntaxKind.Identifier, text: "ModelLink" } };
    const nest = (depth: number): any =>
      depth ? { kind: SyntaxKind.ArrayType, elementType: nest(depth - 1) } : reference;
    expect(nestedRelationOf({} as any, nest(8))).toBe("ModelLink");
    expect(nestedRelationOf({} as any, nest(9))).toBeUndefined();
    expect(nestedRelationOf({} as any, undefined)).toBeUndefined();
  });
});

describe("literalNamesOf", () => {
  it("keeps the text of what is not a string literal", () => {
    expect(literalNamesOf({ kind: SyntaxKind.TypeReference }, () => " Keys ")).toEqual(["Keys"]);
  });
});

describe("backfillRelations", () => {
  it("skips the relations without a known target and the policies NONE", () => {
    const models: Record<string, PolicyRelations> = {
      "App/Company": {
        maps: [
          // Not cascading, or no model: nothing to record
          { attribute: "staff", model: "App/Member", targetLink: "company", cascadeDelete: false },
          { attribute: "ghosts", targetLink: "company", cascadeDelete: true },
          // The parent attribute of the mapped model, and an attribute it does not declare
          { attribute: "members", model: "App/Member", targetLink: "company", cascadeDelete: true },
          { attribute: "guests", model: "App/Member", targetLink: "host", cascadeDelete: true }
        ]
      },
      "App/Member": {
        // No onDelete: CASCADE
        parent: { attribute: "company", model: "App/Company" },
        links: [
          // A target that is not a local model, and a link without a model (generic base)
          { attribute: "mentor", model: "Other/User", type: "LINK", onDelete: "SET_NULL" },
          { attribute: "owner", type: "LINK", onDelete: "CASCADE" }
        ]
      },
      "App/Draft": {
        parent: { attribute: "company", model: "App/Company", onDelete: "NONE" }
      },
      "App/Orphan": {
        // A parent from another module: not a child here
        parent: { attribute: "owner", model: "Other/User" }
      }
    };
    backfillRelations(models);
    // Draft declares Company as its parent with NONE: a child, not a dependent
    expect(models["App/Company"].children).toEqual(["App/Draft", "App/Member"]);
    expect(models["App/Company"].dependents).toEqual([
      { model: "App/Member", attribute: "company", type: "PARENT", onDelete: "CASCADE" },
      { model: "App/Member", attribute: "host", type: "LINK", onDelete: "CASCADE" }
    ]);
    expect(models["App/Member"]).not.toHaveProperty("children");
    expect(models["App/Member"]).not.toHaveProperty("dependents");
    expect(models["App/Orphan"]).not.toHaveProperty("children");
  });
});
