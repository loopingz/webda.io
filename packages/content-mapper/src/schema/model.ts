/**
 * Model schemas — the `Schemas` field of a model entry in
 * `webda.module.json`.
 *
 * Stage 7.2, and the part that needed the accessor read/write distinction.
 * A model is described three times, from three different angles:
 *
 * | schema   | mode       | answers                                  |
 * | -------- | ---------- | ---------------------------------------- |
 * | `Input`  | `dto-in`   | what a client may send                   |
 * | `Output` | `dto-out`  | what the API returns                     |
 * | `Stored` | `output`   | what is persisted                        |
 *
 * A fourth entry, `ServerOnly`, is written for a model with `@serverOnly`
 * attributes: see `serveronly.ts`.
 *
 * Each is taken from an explicit `fromDto` / `toDto` / `toJSON` when the
 * model declares one, and derived from the class shape otherwise. Which of
 * the two applied is recorded in `$webda` and is part of the committed
 * artefact, so it has to be reproduced exactly — see
 * `ModuleGenerator.generateModelSchemas`.
 *
 * The `toJSON(): any` the content mapper adds to a class with generated
 * accessors is not an explicit one. It is never in the sources converted here,
 * but a model extending a class of another package inherits it from the
 * `.d.ts`: it is skipped, see `authoredToJSON`.
 */
import { SyntaxKind } from "typescript/ast";
import { SignatureKind } from "typescript/sync";
import type { Checker, Project, Signature, Type } from "typescript/sync";
import type { ClassDeclaration, Node } from "typescript/ast";
import { GENERATED_MARKER, triviaOf } from "../context.ts";
import { SchemaConverter } from "./converter.ts";
import { pruneServerOnly } from "./serveronly.ts";
import type { JSONSchema7 } from "./types.ts";

/** The three views of a model, as recorded in `webda.module.json`. */
export interface ModelSchemas {
  /** What a client may send. */
  Input: JSONSchema7;
  /** What the API returns. */
  Output: JSONSchema7;
  /** What is persisted. */
  Stored: JSONSchema7;
  /**
   * The `@serverOnly` attributes of the model and the path to those of the behaviors and objects it holds, when it
   * has any. Read from the declared shape: a model overriding `toJSON()` keeps them.
   */
  ServerOnly?: JSONSchema7;
}

/** What is needed to convert a model. */
export interface ModelSchemaOptions {
  /** Project the checker belongs to. */
  project: Project;
  /** The resident checker. */
  checker: Checker;
}

/**
 * Generate a model's Input, Output and Stored schemas.
 * @param declaration - the model class
 * @param options - project and checker
 * @returns the three schemas, each carrying its `$webda` provenance marker, and `ServerOnly` when the model has
 * `@serverOnly` attributes
 */
export function generateModelSchemas(declaration: ClassDeclaration, options: ModelSchemaOptions): ModelSchemas {
  const { checker, project } = options;
  const classType = checker.getTypeAtLocation(declaration);

  /**
   * The first call signature of a method on the model, if it declares one.
   * @param name - the method name
   * @returns the signature, when present
   */
  const signatureOf = (name: string): Signature | undefined => {
    const symbol = checker.getApparentType(classType).getProperty(name) ?? classType.getProperty(name);
    if (!symbol) return undefined;
    const methodType = checker.getTypeOfSymbolAtLocation(symbol, declaration);
    const signatures = checker.getSignaturesOfType(methodType, SignatureKind.Call);
    return signatures.length > 0 ? signatures[0] : undefined;
  };

  /**
   * Convert either an explicit type or the class shape.
   * @param mode - which view to build
   * @param explicit - the declared type, when the model provides one
   * @param marker - the `$webda` value for whichever applied
   * @returns the schema
   */
  const build = (mode: "dto-in" | "dto-out" | "output", explicit: Type | undefined, marker: string): JSONSchema7 => {
    // Stored is the only view with the `@serverOnly` properties
    const converter = new SchemaConverter({ project, checker, mode, keepServerOnly: mode === "output" });
    const schema = explicit ? converter.fromType(explicit, declaration) : converter.fromNode(declaration);
    schema.$webda = marker;
    return schema;
  };

  const toDto = signatureOf("toDto");
  const fromDto = signatureOf("fromDto");
  const toJSON = authoredToJSON(classType, declaration, options);

  const Stored = build("output", toJSON, toJSON ? "toJSON$return" : "toJSON$auto");
  // The return type of an explicit `toJSON` says nothing of the attributes of the class: read them from its shape
  const ServerOnly = pruneServerOnly(toJSON ? build("output", undefined, "toJSON$auto") : Stored);
  return {
    Output: build("dto-out", toDto && checker.getReturnTypeOfSignature(toDto), toDto ? "toDto$return" : "toDto$auto"),
    Input: build(
      "dto-in",
      fromDto && firstParameterType(fromDto, declaration, options),
      fromDto ? "fromDto$param" : "fromDto$auto"
    ),
    Stored,
    ...(ServerOnly ? { ServerOnly } : {})
  };
}

/**
 * The type the `Stored` schema of a model is built from: the return type of the closest `toJSON` written by an author.
 *
 * Generated methods are skipped, their `any` describes nothing. Behind one, an authored method returning `this` stands
 * for the class shape; without any authored method the caller reads the class shape.
 *
 * Known gap: the accessor values a generated method adds to the result of an authored `toJSON` are missing from
 * `Stored`, which only has what the authored return type declares.
 * @param classType - instance type of the model
 * @param location - resolution context
 * @param options - project and checker
 * @returns the type, `classType` for a method returning `this` behind a generated one, undefined without any method
 */
function authoredToJSON(classType: Type, location: Node, options: ModelSchemaOptions): Type | undefined {
  const { checker, project } = options;
  let skipped = false;
  for (let type: Type | undefined = classType; type; type = baseTypeOf(type, checker)) {
    const symbol = checker.getApparentType(type).getProperty("toJSON") ?? type.getProperty("toJSON");
    if (!symbol) return undefined;
    const method = symbol.valueDeclaration?.resolve(project) ?? symbol.declarations[0]?.resolve(project);
    if (method && triviaOf(method.getSourceFile(), method).includes(GENERATED_MARKER)) {
      skipped = true;
      continue;
    }
    if (skipped && (method as { type?: Node } | undefined)?.type?.kind === SyntaxKind.ThisType) return classType;
    const signature = checker.getSignaturesOfType(
      checker.getTypeOfSymbolAtLocation(symbol, location),
      SignatureKind.Call
    )[0];
    return signature && checker.getReturnTypeOfSignature(signature);
  }
  return undefined;
}

/**
 * The type a class extends.
 * @param type - instance type of the class
 * @param checker - the checker
 * @returns the instance type of its parent, undefined when it has none
 */
function baseTypeOf(type: Type, checker: Checker): Type | undefined {
  const symbol = type.getSymbol();
  const declared = symbol && checker.getDeclaredTypeOfSymbol(symbol);
  return ((declared as any)?.getBaseTypes?.() ?? (type as any).getBaseTypes?.() ?? [])[0];
}

/**
 * The declared type of a signature's first parameter.
 *
 * Read from the declaration rather than the signature where possible: a
 * parameter's contextual type can be narrowed, and the Input schema wants
 * what was written down.
 * @param signature - the signature
 * @param location - fallback resolution context
 * @param options - project and checker
 * @returns the parameter type
 */
function firstParameterType(signature: Signature, location: Node, options: ModelSchemaOptions): Type {
  const parameter = signature.getParameters()[0];
  const declaration =
    parameter?.valueDeclaration?.resolve(options.project) ?? parameter?.declarations[0]?.resolve(options.project);
  if (declaration) return options.checker.getTypeAtLocation(declaration);
  /* v8 ignore start */
  return parameter
    ? options.checker.getTypeOfSymbolAtLocation(parameter, location)
    : options.checker.getParameterType(signature, 0);
  /* v8 ignore stop */
}
