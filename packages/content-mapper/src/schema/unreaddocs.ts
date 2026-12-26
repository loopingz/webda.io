/**
 * The visibility tags TypeScript does not read.
 *
 * A JSDoc comment documents an attribute when it is on a line of its own, or first on the line of the attribute. After
 * another attribute, a brace or a decorator, or before a second comment, it is ignored: `@serverOnly` would then be
 * without effect, and the attribute sent to clients. The declarations of the package lose the comment too, so it is
 * reported instead of being read here only.
 */
import { SyntaxKind } from "typescript/ast";
import type { Node } from "typescript/ast";

/**
 * The parts of a comment where the compiler reads no tag: a block of code, a code span (up to the end of the line when it
 * is not closed) and a link.
 */
const QUOTED = /```[^]*?(?:```|$)|`[^`\n]*`?|\{@link(?:code|plain)?\b[^}]*\}?/g;

/**
 * The tags deciding who sees an attribute, or writes it. Like the compiler, anywhere in a comment after a space, even in
 * the middle of a line.
 */
const VISIBILITY_TAG = /(?:^\/\*\*|\s|\n\s*\*)@(serverOnly|readOnly|readonly|SchemaIgnore)(?![\w$-])/;

/** The same tags, first on a line. */
const LEADING_VISIBILITY_TAG = /(?:^\/\*\*+|\n\s*\**)[ \t]*@(serverOnly|readOnly|readonly|SchemaIgnore)(?![\w$-])/;

/** Another JSDoc comment, right after a comment: it is the documentation, and the text before it can be prose. */
const SECOND_COMMENT = /^(?:\s|\/\*(?!\*)[^]*?\*\/|\/\/.*)*\/\*\*/;

/** The spaces and the comments a text starts with. */
const LEADING_COMMENTS = /^(?:\s|\/\*[^]*?\*\/|\/\/.*)*/;

/** An attribute in a comment, right after another comment: the one documenting it. */
const COMMENTED_ATTRIBUTE = /^\s*(?:\/\/|\/\*(?!\*))\s*(?:[\w$]+\s+)*["'[]?[\w$]+["'\]]?\s*[?!]?\s*[:=;(]/;

/** The members a visibility tag is about: their whole declaration is checked. */
const ATTRIBUTES = [
  SyntaxKind.PropertyDeclaration,
  SyntaxKind.PropertySignature,
  SyntaxKind.PropertyAssignment,
  SyntaxKind.GetAccessor,
  SyntaxKind.SetAccessor
];

/**
 * Whether a comment is directly in the declaration of an attribute: not in a string, nor in what the declaration holds
 * and that has its own comments (the members of a type or of an object, the parameters and the code of a function).
 * @param node - the declaration, or a part of it
 * @param start - the start of the comment
 * @param text - the text of the file
 * @returns true when it is about the attribute
 */
function isAbout(node: Node, start: number, text: string): boolean {
  let about = true;
  node.forEachChild(child => {
    const isParameter = child.kind === SyntaxKind.Parameter;
    // The comments before a part are not in it, except the ones of a parameter
    const from = isParameter ? 0 : LEADING_COMMENTS.exec(text.slice(child.pos, child.end))![0].length;
    if (!about || start < child.pos + from || start >= child.end) return;
    const { members, properties, statements } = child as any;
    let leaf = true;
    child.forEachChild(() => {
      leaf = false;
    });
    about = !(isParameter || leaf || members || properties || statements) && isAbout(child, start, text);
  });
  return about;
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
    const root = `${appPath.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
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
  const members: any[] = (node as any).members ?? (node as any).properties ?? [];
  const owner = (node as any).name?.text ?? "a type";
  /**
   * Report the comments between two positions, except the one that is read.
   * @param from - start of the text
   * @param to - end of the text
   * @param place - what the comment is next to, for the message
   * @param read - the comment that is read
   * @param before - where the comments to report start at the latest
   * @param inside - the attribute whose declaration is between the positions
   */
  const report = (from: number, to: number, place: string, read?: Node, before: number = to, inside?: Node) => {
    for (const comment of text.slice(from, to).matchAll(/\/\*\*[^]*?\*\//g)) {
      const start = from + comment.index;
      const next = text.slice(start + comment[0].length, node.end);
      const pattern = SECOND_COMMENT.test(next) ? LEADING_VISIBILITY_TAG : VISIBILITY_TAG;
      const tag = pattern.exec(comment[0].replace(QUOTED, "`"))?.[1];
      // The position of the read comment covers the ones before it on the line of the previous attribute
      if (!tag || start >= before || read?.end === start + comment[0].length) continue;
      // After an attribute, the text of an ordinary comment is about it, whatever it looks like
      const ownLine = /(?:^|\n)\s*$/.test(text.slice(0, start));
      if (ownLine && COMMENTED_ATTRIBUTE.test(next)) continue;
      if (inside && !isAbout(inside, start, text)) continue;
      errors.push(
        `${fileName}: @${tag} is not read ${place}: TypeScript ignores this comment. ` +
          "Write it in the last comment above the attribute, on a line of its own"
      );
    }
  };
  for (const member of members) {
    // A constructor, an index signature: the comments before it, not the ones of its parameters
    const end = member.name?.end ?? member.pos + LEADING_COMMENTS.exec(text.slice(member.pos))![0].length;
    const name = member.name?.text;
    report(member.pos, end, name ? `before ${name} in ${owner}` : `in ${owner}`, member.jsDoc?.at(-1));
    if (ATTRIBUTES.includes(member.kind)) {
      report(
        end,
        member.end,
        `in the declaration of ${name ?? "an attribute"} in ${owner}`,
        undefined,
        member.end,
        member
      );
    }
  }
  if (members.length) {
    // On a line of its own, a comment is not about the attribute before it
    const last = members.at(-1).end;
    const line = /^.*/.exec(text.slice(last, node.end))![0];
    report(last, node.end, `at the end of ${owner}`, undefined, last + line.length);
  }
  return errors;
}
