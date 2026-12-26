/**
 * The visibility tags TypeScript does not read.
 *
 * A JSDoc comment documents an attribute when it is on a line of its own, or first on the line of the attribute. After
 * another attribute, a brace or a decorator, or before a second comment, it is ignored: `@serverOnly` would then be
 * without effect, and the attribute sent to clients. The declarations of the package lose the comment too, so it is
 * reported instead of being read here only.
 */
import type { Node } from "typescript/ast";

/** The tags deciding who sees an attribute, or writes it, first on a line of a comment: prose can name them too. */
const VISIBILITY_TAG = /(?:^\/\*\*+|\n\s*\**)[ \t]*@(serverOnly|readOnly|readonly|SchemaIgnore)\b/;

/** The spaces and the comments a text starts with. */
const LEADING_COMMENTS = /^(?:\s|\/\*[^]*?\*\/|\/\/.*)*/;

/** An attribute in a comment, right after another comment: the one documenting it. */
const COMMENTED_ATTRIBUTE = /^\s*(?:\/\/|\/\*(?!\*))\s*(?:[\w$]+\s+)*["'[]?[\w$]+["'\]]?\s*[?!]?\s*[:=;(]/;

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
   */
  const report = (from: number, to: number, place: string, read?: Node, before: number = to) => {
    for (const comment of text.slice(from, to).matchAll(/\/\*\*[^]*?\*\//g)) {
      const tag = VISIBILITY_TAG.exec(comment[0])?.[1];
      const start = from + comment.index;
      if (!tag || start >= before || (read && read.pos <= start && start < read.end)) continue;
      if (COMMENTED_ATTRIBUTE.test(text.slice(start + comment[0].length, node.end))) continue;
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
  }
  if (members.length) {
    // On a line of its own, a comment is not about the attribute before it
    const last = members.at(-1).end;
    const line = /^.*/.exec(text.slice(last, node.end))![0];
    report(last, node.end, `at the end of ${owner}`, undefined, last + line.length);
  }
  return errors;
}
