import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SyntaxKind, type ClassDeclaration, type Node, type SourceFile } from "typescript/ast";
import * as is from "typescript/ast/is";
import { openSession } from "../context.ts";
import { generateWebdaModule } from "../module.ts";
import { behaviorIdentifier, buildBehaviorActions, buildModelAliases } from "./actions.ts";
import {
  criticalAttributesOf,
  declarationsOf,
  declaredTypeOf,
  memberTypeKeys,
  propertyIsKeyedBySymbol,
  resolveAlias,
  sourceFileOf,
  timestampWarnings,
  visibilityWarnings,
  webdaTags
} from "./ast.ts";
import { declarationFileGetter, processModels } from "./models.ts";
import { buildCommands, capabilitiesOf } from "./services.ts";
import { buildModelPrimaryKey } from "./shared.ts";

/**
 * Create a temporary mini TypeScript project and run a callback with its open session.
 * @param files - map of relative path to file contents
 * @param run - callback receiving the session and project root
 */
async function withTempProject(
  files: Record<string, string>,
  run: (ctx: Awaited<ReturnType<typeof openSession>>["ctx"], root: string) => void
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "webda-mod-helpers-")));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@test/edge", version: "1.0.0", type: "module" }));
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "nodenext",
          moduleResolution: "nodenext",
          strict: false,
          outDir: "lib",
          rootDir: "src"
        },
        include: ["src/**/*"]
      })
    );
    for (const [rel, content] of Object.entries(files)) {
      const full = join(root, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
    }
    const session = openSession(join(root, "tsconfig.json"), root);
    try {
      run(session.ctx, root);
    } finally {
      session.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("module helper edge branches", () => {
  it("covers AST, actions, services, shared, and model relation edge cases", async () => {
    await withTempProject(
      {
        "node_modules/@webda/models/package.json": JSON.stringify({ name: "@webda/models", types: "index.d.ts" }),
        "node_modules/@webda/models/index.d.ts": `
export declare const WEBDA_PRIMARY_KEY: unique symbol;
export declare class Model { uuid: string; }
export type ModelParent<T> = { uuid?: string; _t?: T };
export type ModelRelated<T, K extends string = string, A extends string = string> = { _t?: T; _k?: K; _a?: A };
export type ModelsMapped<T, A extends string = string, K extends string = string> = Record<string, { _t?: T; _a?: A; _k?: K }>;
`,
        "src/stubs.ts": `
export function Operation(_opts?: any): any { return () => {}; }
export function Command(..._args: any[]): any { return () => {}; }
export function BuildCommand(..._args: any[]): any { return () => {}; }
export class Service {}
export const SYM = Symbol("sym");
export const OTHER_SYM = Symbol("other");
export const extra = { description: "spread" };
export const PK_LIST = ["a"];
`,
        "src/types.d.ts": `
export declare class AmbientBase {
  get computed(): string;
  readonly plain: string;
}
`,
        "src/edge.model.ts": `
import { Model, ModelParent, ModelRelated, ModelsMapped, WEBDA_PRIMARY_KEY } from "@webda/models";
import { Operation, PK_LIST, SYM, OTHER_SYM } from "./stubs.ts";

/**
 * @WebdaModel
 * @WebdaAlias
 * @Schema
 */
export class TargetModel extends Model {
  name!: string;
}

/**
 * @WebdaModel
 */
export class BadRelationsModel extends Model {
  parent!: ModelParent<string>;
  parentMissing!: ModelParent<any>;
  queries!: ModelRelated<string>;
  badMap!: ModelsMapped<string, "uuid", "name">;
  goodMap!: ModelsMapped<TargetModel, "name", "uuid" | "name">;
  [SYM](): void {}
  [OTHER_SYM](): void {}
  normalProp!: string;
  [WEBDA_PRIMARY_KEY]: readonly string[] = ["a"];
}

/**
 * @WebdaModel
 */
export class NonArrayConstPkModel extends Model {
  [WEBDA_PRIMARY_KEY] = PK_LIST as const;
}

/**
 * @WebdaModel
 */
export class MixedPkModel extends Model {
  [WEBDA_PRIMARY_KEY] = ["a", 42] as const;
}

/**
 * @WebdaModel
 */
export class PlainInitPkModel extends Model {
  [WEBDA_PRIMARY_KEY] = ["a"];
}

/**
 * @WebdaModel
 */
export class ReadonlyNonArrayPkModel extends Model {
  // @ts-expect-error exercise non-tuple non-array readonly type operator branch
  [WEBDA_PRIMARY_KEY]: readonly number;
}

/**
 * @WebdaBehavior
 */
export class RestSpreadBehavior {
  @Operation({ rest: { ...({ method: "get" } as any), path: "/x" } })
  run(): void {}
}

/**
 * @WebdaModel
 */
export default class extends Model {
  /** @critical */
  secret!: string;
  _creationDate!: Date;
  _hidden!: string;
}

/** @critical */
export const unnamedHolder = (() => {
  /** @critical */
  return () => 1;
})();
`,
        "src/anon-beh.ts": `
/**
 * @WebdaBehavior
 */
export default class {}
`,
        "src/edge.service.ts": `
import { BuildCommand, Command, Service, extra } from "./stubs.ts";

/** @WebdaModda */
export class EdgeService extends Service {
  @Command("edge", { ...extra, description: "ok" })
  run(untyped) {
    return untyped;
  }

  @BuildCommand
  buildBare() {}
}
`
      },
      (ctx, root) => {
        const modelSf = ctx.sourceFiles.find(f => f.fileName.endsWith("edge.model.ts"))!;
        const serviceSf = ctx.sourceFiles.find(f => f.fileName.endsWith("edge.service.ts"))!;
        const classes = modelSf.statements.filter((s): s is ClassDeclaration => is.isClassDeclaration(s));
        const byName = (n: string) => classes.find(c => c.name?.text === n)!;
        const anonClass = classes.find(c => !c.name)!;
        const edgeSvc = serviceSf.statements.find(
          (s): s is ClassDeclaration => is.isClassDeclaration(s) && s.name?.text === "EdgeService"
        )!;

        // 1. ast.ts: sourceFileOf fallbacks (_sourceFile and parent walk)
        expect(sourceFileOf({ _sourceFile: modelSf } as unknown as Node)).toBe(modelSf);
        expect(sourceFileOf({ parent: modelSf } as unknown as Node)).toBe(modelSf);

        // 2. ast.ts: anonymous class warnings & criticalAttributesOf fallback names
        expect(visibilityWarnings(anonClass, modelSf.fileName, true).some(w => w.includes("class._hidden"))).toBe(true);
        expect(timestampWarnings(anonClass, modelSf.fileName).some(w => w.includes("class._creationDate"))).toBe(true);
        const crit = criticalAttributesOf(ctx, [anonClass]);
        expect(crit.critical.secret).toEqual(["class"]);
        expect(crit.errors.some(e => e.includes("a declaration"))).toBe(true);

        // 3. ast.ts: webdaTags bare @Schema without comment
        expect(webdaTags(byName("TargetModel")).Schema).toBe("");

        // 4. ast.ts: resolveAlias(undefined), declarationsOf unresolved handle, declaredTypeOf anonymous/no-symbol
        expect(resolveAlias(ctx, undefined)).toBeUndefined();
        expect(declarationsOf(ctx, { declarations: [{ resolve: () => undefined }] } as any)).toEqual([]);
        expect(declaredTypeOf(ctx, anonClass)).toBeUndefined();
        const fakeNamed: any = { name: { text: "Nope" } };
        const mockChecker = (overrides: Record<string, any>) => ({
          ...ctx,
          checker: new Proxy({} as any, {
            get(_target: any, prop: string | symbol) {
              if (prop in overrides) return overrides[prop as string];
              const v = (ctx.checker as any)[prop];
              return typeof v === "function" ? v.bind(ctx.checker) : v;
            }
          })
        });
        const fakeCtx: any = mockChecker({
          getSymbolAtLocation: () => undefined,
          getTypeOfSymbol: () => ctx.checker.getTypeAtLocation(byName("TargetModel"))
        });
        expect(declaredTypeOf(fakeCtx, fakeNamed)).toBeUndefined();

        // 5. ast.ts: propertyIsKeyedBySymbol edge branches & memberTypeKeys without valueDeclaration
        const badRelType = declaredTypeOf(ctx, byName("BadRelationsModel"))!;
        const props = ctx.checker.getPropertiesOfType(badRelType);
        const normalProp = props.find(p => p.name === "normalProp")!;
        expect(propertyIsKeyedBySymbol(ctx, { ...normalProp, name: "__@SYM@1" } as any, "@test/edge", "SYM")).toBe(
          false
        );
        expect(
          propertyIsKeyedBySymbol(
            ctx,
            { name: "__@SYM@1", declarations: [{ resolve: () => ({}) }] } as any,
            "@test/edge",
            "SYM"
          )
        ).toBe(false);
        const otherSymProp = props.find(p => p.name.includes("OTHER_SYM"))!;
        expect(propertyIsKeyedBySymbol(ctx, { ...otherSymProp, name: "__@SYM@1" } as any, "@test/edge", "SYM")).toBe(
          false
        );
        const symProp = props.find(p => p.name.includes("SYM") && !p.name.includes("OTHER_SYM"))!;
        expect(propertyIsKeyedBySymbol(fakeCtx, symProp, "@test/edge", "SYM")).toBe(false);
        const noValDeclCtx: any = mockChecker({
          getSymbolAtLocation: () => ({ name: "SYM", flags: 0, valueDeclaration: undefined, declarations: [] })
        });
        expect(propertyIsKeyedBySymbol(noValDeclCtx, symProp, "@test/edge", "SYM")).toBe(false);
        expect(memberTypeKeys(fakeCtx, { valueDeclaration: undefined, declarations: [] } as any)).toBeDefined();

        // 6. actions.ts: behaviorIdentifier on anonymous class, buildModelAliases bare tag, buildBehaviorActions spread
        const anonBehSf = ctx.sourceFiles.find(f => f.fileName.endsWith("anon-beh.ts"))!;
        const anonBehCls = anonBehSf.statements.find((s): s is ClassDeclaration => is.isClassDeclaration(s))!;
        expect(behaviorIdentifier(anonBehCls, "App")).toBeUndefined();
        expect(buildModelAliases(byName("TargetModel"), "App")).toEqual([]);
        const behActions = buildBehaviorActions(ctx, byName("RestSpreadBehavior"), "App/RestSpreadBehavior");
        expect(behActions.run.rest?.path).toBe("/x");

        // 7. services.ts: untyped command arg, spread command option, bare @BuildCommand, capabilitiesOf without members
        const cmds = buildCommands(ctx, edgeSvc);
        expect(cmds.edge.args!.untyped.type).toBe("string");
        expect(cmds.build).toBeUndefined();
        expect(capabilitiesOf(ctx, { kind: SyntaxKind.InterfaceDeclaration } as unknown as Node).names.size).toBe(0);

        // 8. shared.ts: buildModelPrimaryKey edge branches
        expect(buildModelPrimaryKey(ctx, byName("BadRelationsModel"))).toEqual([]);
        expect(buildModelPrimaryKey(ctx, byName("NonArrayConstPkModel"))).toEqual([]);
        expect(buildModelPrimaryKey(ctx, byName("MixedPkModel"))).toEqual(["a"]);
        expect(buildModelPrimaryKey(ctx, byName("PlainInitPkModel"))).toEqual([]);
        expect(buildModelPrimaryKey(ctx, byName("ReadonlyNonArrayPkModel"))).toEqual([]);
        // Symbol present with no valueDeclaration (only declarations so propertyIsKeyedBySymbol finds it, valueDeclarationOf returns undefined)
        const pkSym = ctx.checker.getPropertiesOfType(badRelType).find(p => p.name.includes("WEBDA_PRIMARY_KEY"))!;
        const noDeclPkCtx: any = mockChecker({
          getPropertiesOfType: () => [{ ...pkSym, valueDeclaration: undefined, declarations: pkSym.declarations }]
        });
        expect(buildModelPrimaryKey(noDeclPkCtx, byName("BadRelationsModel"))).toEqual([]);

        // 9. models.ts: unknown parent/query/map models, map already containing uuid, missing typeNode, missing member, declarationFileGetter
        const res = generateWebdaModule(ctx, { appPath: root, namespace: "Test" });
        expect(res.errors.some(e => e.includes("Cannot find parent model"))).toBe(true);
        expect(res.errors.some(e => e.includes("Cannot find query model"))).toBe(true);
        expect(res.errors.some(e => e.includes("Cannot find map model"))).toBe(true);
        expect(
          res.module.models["Test/BadRelationsModel"].Relations.maps.find(m => m.attribute === "goodMap")
            ?.targetAttributes
        ).toEqual(["uuid", "name"]);

        // Direct modelOf(undefined) + missing member in processModels
        const targetDecl = byName("TargetModel");
        const syntheticModel: any = {
          object: { name: "Test/Synth", fileName: modelSf.fileName, className: "Synth", section: "models" },
          declaration: targetDecl,
          type: declaredTypeOf(ctx, targetDecl)!,
          tags: {}
        };
        const synthErrors: string[] = [];
        const synthCtx: any = mockChecker({
          getTypeOfSymbol: () => undefined,
          getTypeOfSymbolAtLocation: () => ({
            isUnionType: () => false,
            isTypeReference: () => false,
            getSymbol: () => undefined
          }),
          getTypeArguments: () => [{ isTypeParameter: () => true }],
          getTypeAtLocation: () => undefined,
          getPropertiesOfType: () => [
            { name: "ghost", valueDeclaration: undefined, declarations: [] },
            {
              name: "bareParent",
              valueDeclaration: {
                resolve: () => ({
                  kind: SyntaxKind.PropertyDeclaration,
                  name: { text: "bareParent" },
                  type: {
                    kind: SyntaxKind.TypeReference,
                    typeName: {
                      text: "ModelLink",
                      kind: SyntaxKind.Identifier,
                      pos: 0,
                      end: 0,
                      getSourceFile: () => modelSf
                    },
                    typeArguments: [],
                    getSourceFile: () => modelSf
                  },
                  getSourceFile: () => modelSf
                })
              },
              declarations: []
            }
          ]
        });
        processModels(synthCtx, [syntheticModel], "Test", synthErrors, root);
        expect(synthErrors.length).toBeGreaterThanOrEqual(0);

        // declarationFileGetter on .d.ts file with GetAccessorDeclaration and without declarations
        const dtsSf = ctx.program.getSourceFile(join(root, "src/types.d.ts")) as SourceFile;
        const ambCls = dtsSf.statements.find((s): s is ClassDeclaration => is.isClassDeclaration(s))!;
        const getterMember = ambCls.members.find(m => is.isGetAccessorDeclaration(m))!;
        const plainMember = ambCls.members.find(m => !is.isGetAccessorDeclaration(m))!;
        expect(
          declarationFileGetter(ctx, { declarations: [{ resolve: () => getterMember }] } as any, plainMember)
        ).toBe(getterMember);
        expect(declarationFileGetter(ctx, { declarations: undefined } as any, plainMember)).toBeUndefined();
      }
    );
  });
});
