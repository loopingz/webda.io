/**
 * The visibility tags TypeScript does not read.
 *
 * A JSDoc comment documents an attribute when it is on a line of its own, or first on the line of the attribute. After
 * another attribute, a brace or a decorator, or before a second comment, it is ignored: `@serverOnly` would then be
 * without effect, and the attribute sent to clients. The declarations of the package lose the comment too, so it is
 * reported instead of being read here only.
 */
import { join } from "node:path";
import { SyntaxKind } from "typescript/ast";
import type { Node } from "typescript/ast";
import { skipTrivia } from "typescript/ast/scanner";
import {
  documentationComments,
  documentedAgainIn,
  documentsCommentedAttribute,
  isFirstOnLine,
  visibilityTag
} from "./comments.ts";

/** The members a visibility tag is about: their whole declaration is checked. */
const ATTRIBUTES = [
  SyntaxKind.PropertyDeclaration,
  SyntaxKind.PropertySignature,
  SyntaxKind.PropertyAssignment,
  SyntaxKind.GetAccessor,
  SyntaxKind.SetAccessor
];

/** The literals whose text can look like a comment. */
const LITERALS = [
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead,
  SyntaxKind.TemplateMiddle,
  SyntaxKind.TemplateTail,
  SyntaxKind.RegularExpressionLiteral
];

/** A part of a file: positions in its text. */
type Part = [from: number, to: number];

/**
 * What is left of a part of a file without some others.
 * @param from - start of the part
 * @param to - its end
 * @param others - what to leave out
 * @returns the start and the end of each piece
 */
function without(from: number, to: number, others: Part[]): Part[] {
  const parts: Part[] = [];
  for (const [start, end] of others.sort((a, b) => a[0] - b[0])) {
    parts.push([from, start]);
    from = Math.max(from, end);
  }
  return [...parts, [from, to]];
}

/**
 * The parts before the end of the name of a member where a comment can be: not in a string, a template or a regular
 * expression, of the arguments of a decorator or of the name.
 * @param member - the member
 * @param to - the end of its name
 * @param text - the text of the file
 * @returns the start and the end of each part
 */
function partsBefore(member: Node, to: number, text: string): Part[] {
  const literals: Part[] = [];
  const nodes = [member];
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    node.forEachChild(child => {
      if (LITERALS.includes(child.kind)) literals.push([skipTrivia(text, child.pos), child.end]);
      else if (child.pos < to) nodes.push(child);
    });
  }
  return without(
    member.pos,
    to,
    literals.filter(([, end]) => end <= to)
  );
}

/**
 * The parts of the declaration of an attribute where a comment is about it: not in a string, nor in what the declaration
 * holds and that has its own comments (the members of a type or of an object, the parameters and the code of a function).
 * @param declaration - the declaration
 * @param from - where to start in it
 * @param text - the text of the file
 * @returns the start and the end of each part
 */
function ownParts(declaration: Node, from: number, text: string): Part[] {
  const others: Part[] = [];
  const nodes = [declaration];
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    node.forEachChild(child => {
      if (child.kind === SyntaxKind.Parameter) {
        others.push([child.pos, child.end]);
        return;
      }
      const { members, properties, statements } = child as any;
      let leaf = true;
      child.forEachChild(() => {
        leaf = false;
      });
      if (!leaf && !members && !properties && !statements) {
        nodes.push(child);
        return;
      }
      // The comments before it are about the attribute
      others.push([skipTrivia(text, child.pos), child.end]);
    });
  }
  return without(from, declaration.end, others);
}

/** The types holding the attributes read for the schemas of a project. */
export class AttributeOwners {
  /** The types, by place: the same one can be resolved to several nodes. */
  private readonly owners = new Map<string, Node>();

  /**
   * Add the type holding an attribute.
   * @param declaration - the declaration of the attribute
   */
  add(declaration: Node): void {
    const owner = declaration.parent;
    this.owners.set(`${owner.getSourceFile().fileName}:${owner.pos}`, owner);
  }

  /**
   * Find the visibility tags without effect in these types, for the ones the project declares.
   * @param appPath - project directory
   * @returns one error per comment
   */
  unreadVisibilityErrors(appPath: string): string[] {
    const root = join(appPath, "/").replace(/\\/g, "/");
    return [...this.owners.values()].flatMap(owner => {
      const { fileName } = owner.getSourceFile();
      const own = fileName.startsWith(root) && !fileName.includes("/node_modules/") && !/\.d\.[cm]?ts$/.test(fileName);
      return own ? unreadIn(owner, fileName) : [];
    });
  }
}

/**
 * Find the visibility tags without effect around the members of a type.
 * @param node - a class, an interface, a type literal or an object
 * @param fileName - its file, for the message
 * @returns one error per comment
 */
function unreadIn(node: Node, fileName: string): string[] {
  const { text } = node.getSourceFile();
  const errors: string[] = [];
  const isDocumentedAgain = documentedAgainIn(text);
  const members: any[] = (node as any).members ?? (node as any).properties ?? [];
  const owner = (node as any).name?.text ?? "a type";
  /**
   * Report the comments between two positions, except the one that is read.
   * @param from - start of the text
   * @param to - end of the text
   * @param place - what the comment is next to, for the message
   * @param read - the comment that is read
   * @param before - where the comments to report start at the latest
   */
  const report = (from: number, to: number, place: string, read?: Node, before: number = to) => {
    for (const { start, end } of documentationComments(text, from, to)) {
      // The position of the read comment covers the ones before it on the line of the previous attribute
      if (start >= before || read?.end === end) continue;
      const tag = visibilityTag(text.slice(start, end), isDocumentedAgain(end));
      // After an attribute, the text of an ordinary comment is about it, whatever it looks like
      if (!tag || (isFirstOnLine(text, start) && documentsCommentedAttribute(text, end))) continue;
      errors.push(
        `${fileName}: @${tag} is not read ${place}: TypeScript ignores this comment. ` +
          "Write it in the last comment above the attribute, on a line of its own"
      );
    }
  };
  for (const member of members) {
    // A constructor, an index signature: the comments before it, not the ones of its parameters
    const end = member.name?.end ?? skipTrivia(text, member.pos);
    const name = member.name?.text;
    for (const [from, to] of partsBefore(member, end, text)) {
      report(from, to, name ? `before ${name} in ${owner}` : `in ${owner}`, member.jsDoc?.at(-1));
    }
    if (ATTRIBUTES.includes(member.kind)) {
      for (const [from, to] of ownParts(member, end, text)) {
        report(from, to, `in the declaration of ${name ?? "an attribute"} in ${owner}`);
      }
    }
  }
  if (members.length) {
    // On a line of its own, a comment is not about the attribute before it
    const last = members.at(-1).end;
    const [line] = text.slice(last, node.end).split("\n", 1);
    report(last, node.end, `at the end of ${owner}`, undefined, last + line.length);
  }
  return errors;
}
