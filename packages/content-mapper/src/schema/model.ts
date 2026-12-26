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
 * Each is taken from an explicit `fromDto` / `toDTO` / `toJSON` when the
 * model declares one, and derived from the class shape otherwise. Which of
 * the two applied is recorded in `$webda`, for `Output`:
 *
 * - `toDTO$return`, `toJSON$return`: the return type the model declares;
 * - `toDTO$auto`: the model has neither, its default `toDTO()` sends the
 *   class shape;
 * - `toDTO$open`, `toJSON$open`: the model has one that does not say what it
 *   returns (`any`, `this`, an inferred type). The schema is the class shape,
 *   for the contracts of the transports; what is really sent is not known, and
 *   the runtime does not let a client query it.
 */
import { SignatureKind } from "typescript/sync";
import type { Checker, Project, Signature, Type } from "typescript/sync";
import type { ClassDeclaration, Node } from "typescript/ast";
import { SchemaConverter } from "./converter.ts";
import { hasGeneratedJSON, ownSerialiser } from "./publicform.ts";
import { pruneServerOnly, removeServerOnly } from "./serveronly.ts";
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
  /** Called with the declaration of each attribute read, in the model and in the types it holds. */
  onAttribute?: (declaration: Node) => void;
}

/**
 * Generate a model's Input, Output and Stored schemas.
 * @param declaration - the model class
 * @param options - project and checker
 * @returns the three schemas, each carrying its `$webda` provenance marker, and `ServerOnly` when the model has
 * `@serverOnly` attributes
 */
export function generateModelSchemas(declaration: ClassDeclaration, options: ModelSchemaOptions): ModelSchemas {
  const { checker, project, onAttribute } = options;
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
   * @param classShape - read the nested classes from their attributes, whatever their `toJSON()` declares
   * @returns the schema
   */
  const build = (
    mode: "dto-in" | "dto-out" | "output",
    explicit: Type | undefined,
    marker: string,
    classShape: boolean = false
  ): JSONSchema7 => {
    // Stored is the only view with the `@serverOnly` properties
    const keepServerOnly = mode === "output";
    const converter = new SchemaConverter({ project, checker, mode, keepServerOnly, classShape, onAttribute });
    const schema = explicit ? converter.fromType(explicit, declaration) : converter.fromNode(declaration);
    schema.$webda = marker;
    return schema;
  };

  const fromDto = signatureOf("fromDto");
  const toJSON = signatureOf("toJSON");
  const ownDTO = ownSerialiser(classType, "toDTO", checker, project);
  const ownJSON = ownSerialiser(classType, "toJSON", checker, project);

  // A generated `toJSON(): any` says nothing of what is stored: the shape of the class does
  const storedType = toJSON && checker.getReturnTypeOfSignature(toJSON);
  const stored = hasGeneratedJSON(classType, checker, project) ? undefined : (ownJSON?.returns ?? storedType);
  const Stored = build("output", stored, stored ? "toJSON$return" : "toJSON$auto");
  // The return type of an explicit `toJSON` says nothing of the attributes of a class: read them from its shape
  const ServerOnly = pruneServerOnly(build("output", undefined, "toJSON$auto", true));

  // What each parent class keeps for the server in the attributes this class declares again: its own `ServerOnly` does
  // not have what is inside them
  const redeclared: JSONSchema7[] = [];
  for (let parent = parentOf(classType, checker); parent; parent = parentOf(parent, checker)) {
    const names = checker
      .getPropertiesOfType(parent)
      .map(property => property.name)
      .filter(name => isRedeclared(name, classType, parent!, options));
    if (!names.length) continue;
    const kept: any = pruneServerOnly(build("output", parent, "toJSON$auto", true));
    const properties = Object.entries<any>(kept?.properties ?? {}).filter(([name]) => names.includes(name));
    redeclared.push({ properties: Object.fromEntries(properties), definitions: kept?.definitions });
  }
  const withoutRedeclared = (schema: JSONSchema7) =>
    redeclared.reduce((reduced, kept) => removeServerOnly(reduced, kept), schema);

  /**
   * The Output schema: what the `toDTO()` of the model declares, or its `toJSON()` that the default `toDTO()` sends.
   * @returns the schema, the shape of the class marked `$open` when the method of the model does not say what it returns
   */
  const output = (): JSONSchema7 => {
    const own = ownDTO ?? ownJSON;
    if (!own) return withoutRedeclared(build("dto-out", undefined, "toDTO$auto"));
    const method = ownDTO ? "toDTO" : "toJSON";
    const declared = own.returns && build("dto-out", own.returns, `${method}$return`);
    const shape = build("dto-out", undefined, `${method}$open`);
    if (!declared?.properties) return shape;
    // The documentation of the model, not the one of a utility type such as `Omit`
    declared.description = shape.description;
    if (own.holder) {
      const inherited = new Set(checker.getPropertiesOfType(own.holder).map(property => property.name));
      const added = Object.keys(shape.properties!).filter(name => !inherited.has(name));
      added.forEach(name => (declared.properties![name] = shape.properties![name]));
      declared.required = [
        ...(declared.required ?? []),
        ...added.filter(name => shape.required?.includes(name))
      ].sort();
      declared.definitions = { ...shape.definitions, ...declared.definitions };
    }
    // The default `toDTO()` removes them from the JSON form
    if (ownDTO) return declared;
    return withoutRedeclared(ServerOnly ? removeServerOnly(declared, ServerOnly) : declared);
  };
  return {
    Output: output(),
    Input: fromDto
      ? build("dto-in", firstParameterType(fromDto, declaration, options), "fromDto$param")
      : withoutRedeclared(build("dto-in", undefined, "fromDto$auto")),
    Stored,
    ...(ServerOnly ? { ServerOnly } : {})
  };
}

/**
 * The parent class of a class.
 * @param type - the type of the class
 * @param checker - the resident checker
 * @returns the type of the parent class, when there is one
 */
function parentOf(type: Type, checker: Checker): Type | undefined {
  return checker.getBaseTypes(type as any)[0];
}

/**
 * Whether a class, or a class between them, declares again an attribute of a parent class.
 * @param name - the attribute
 * @param type - the type of the class
 * @param parent - the type of the parent class
 * @param options - project and checker
 * @returns true when the declarations differ
 */
function isRedeclared(name: string, type: Type, parent: Type, options: ModelSchemaOptions): boolean {
  const [own, inherited] = [type, parent].map(holder => {
    const node = options.checker.getPropertyOfType(holder, name)?.declarations[0]?.resolve(options.project);
    return node && `${node.getSourceFile().fileName}:${node.pos}`;
  });
  return own !== inherited;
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
