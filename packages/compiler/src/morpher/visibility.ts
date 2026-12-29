import { ClassDeclaration, PropertyDeclaration, Scope, SourceFile, SyntaxKind } from "ts-morph";

/**
 * Framework models whose name does not end with `Model`
 */
const FRAMEWORK_MODELS = new Set(["User", "SimpleUser", "Ident", "RefreshToken"]);

/**
 * Whether a class is a model: it is tagged `@WebdaModel`, or one of its ancestors is, or is a class named `*Model`
 * or a model of the framework (`class Admin extends User`)
 * @param declaration - the class
 * @param depth - ancestors already walked
 * @returns true for a model
 */
function isModel(declaration: ClassDeclaration, depth: number = 0): boolean {
  if (declaration.getJsDocs().some(doc => doc.getTags().some(tag => tag.getTagName() === "WebdaModel"))) {
    return true;
  }
  const parent = declaration.getExtends()?.getExpression().getText().split(".").pop();
  if (!parent) {
    return false;
  }
  if (parent.endsWith("Model") || FRAMEWORK_MODELS.has(parent)) {
    return true;
  }
  // A class of the application extending another one: follow it when its declaration is known
  const base = declaration.getBaseClass();
  return !!base && depth < 32 && isModel(base, depth + 1);
}

/**
 * Whether a class is a behavior: it is tagged `@WebdaBehavior`
 * @param declaration - the class
 * @returns true for a behavior
 */
function isBehavior(declaration: ClassDeclaration): boolean {
  return declaration.getJsDocs().some(doc => doc.getTags().some(tag => tag.getTagName() === "WebdaBehavior"));
}

/**
 * A text replacement in a source file
 */
type Edit = { start: number; end: number; text: string };

/**
 * The edit adding a JSDoc tag to a property: in its last JSDoc block, or in a new one
 *
 * Written as text so the file keeps its own indentation.
 * @param property - the property
 * @param tagName - the tag, without `@`
 * @returns the edit
 */
function tagEdit(property: PropertyDeclaration, tagName: string): Edit {
  const text = property.getSourceFile().getFullText();
  const doc = property.getJsDocs().pop();
  const start = doc ? doc.getStart() : property.getStart();
  const indent = /[ \t]*$/.exec(text.substring(0, start))![0];
  if (!doc) {
    return { start, end: start, text: `/** @${tagName} */\n${indent}` };
  }
  const docText = doc.getText();
  const lastLine = docText.lastIndexOf("\n");
  if (lastLine >= 0) {
    // Before the line closing the block
    const at = start + lastLine;
    return { start: at, end: at, text: `\n${indent} * @${tagName}` };
  }
  // A one-line block is opened
  const content = docText.substring(3, docText.length - 2).trim();
  return {
    start,
    end: doc.getEnd(),
    text: `/**\n${indent} * ${content}\n${indent} * @${tagName}\n${indent} */`
  };
}

/**
 * Morpher module that states the Webda 3 attribute prefixes of the models as annotations.
 *
 * Webda 3 read the visibility of an attribute from its name: `_name` could not be set through the API, and
 * `__name` never left the server. Webda 4 generates the schemas of a model from its declaration, where a name
 * means nothing: the same intent is written `@readOnly` (or the `readonly` modifier) and `@serverOnly`.
 *
 * The attributes keep their name. Private and protected attributes are left alone: they are in no schema.
 *
 * A behavior (`@WebdaBehavior`) gets `@serverOnly` on its `__name` attributes: they are stored with the model holding
 * it. Its `_name` attributes are left alone, as a client never writes the state of a behavior.
 *
 * @param sourceFile - The ts-morph SourceFile to transform (modified in place)
 *
 * @example
 * ```typescript
 * // Before morpher:
 * class User extends CoreModel {
 *   _lastLogin: Date;
 *   __password: string;
 * }
 *
 * // After morpher:
 * class User extends CoreModel {
 *   /** @readOnly *\/
 *   _lastLogin: Date;
 *   /** @serverOnly *\/
 *   __password: string;
 * }
 * ```
 */
export function annotatePrefixedAttributes(sourceFile: SourceFile): void {
  const edits: Edit[] = [];
  for (const declaration of sourceFile.getDescendantsOfKind(SyntaxKind.ClassDeclaration)) {
    const model = isModel(declaration);
    if (!model && !isBehavior(declaration)) continue;
    for (const property of declaration.getProperties()) {
      const name = property.getName();
      if (!name.startsWith("_") || property.isStatic()) continue;
      const scope = property.getScope();
      if (scope === Scope.Private || scope === Scope.Protected) continue;
      const tags = property.getJsDocs().flatMap(doc => doc.getTags().map(tag => tag.getTagName()));
      if (["serverOnly", "critical", "SchemaIgnore"].some(tag => tags.includes(tag))) continue;
      if (name.startsWith("__")) {
        edits.push(tagEdit(property, "serverOnly"));
      } else if (
        model &&
        !property.isReadonly() &&
        // `@createdAt` and `@updatedAt` are set by Webda, so not taken from a client
        !["readOnly", "readonly", "createdAt", "updatedAt"].some(tag => tags.includes(tag))
      ) {
        edits.push(tagEdit(property, "readOnly"));
      }
    }
  }
  if (!edits.length) return;
  // From the end, so the positions of the edits still to apply stay valid
  let text = sourceFile.getFullText();
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    text = text.substring(0, edit.start) + edit.text + text.substring(edit.end);
  }
  sourceFile.replaceWithText(text);
}
