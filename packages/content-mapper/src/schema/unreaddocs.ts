/**
 * The visibility tags TypeScript does not read.
 *
 * A JSDoc comment documents an attribute when it is on a line of its own, or first on the line of the attribute. After
 * another attribute, a brace or a decorator, or before a second comment, it is ignored: `@serverOnly` would then be
 * without effect, and the attribute sent to clients. The declarations of the package lose the comment too, so it is
 * reported instead of being read here only.
 */
import type { Node } from "typescript/ast";
import type { AnalysisContext } from "../plan.ts";

/** The tags deciding who sees an attribute, or writes it. */
const VISIBILITY_TAG = /@(serverOnly|readOnly|readonly|SchemaIgnore)\b/;

/** The spaces and the comments a text starts with. */
const LEADING_COMMENTS = /^(?:\s|\/\*[^]*?\*\/|\/\/.*)*/;

/**
 * Find the visibility tags without effect in the sources of a project.
 * @param ctx - analysis context
 * @param appPath - project directory
 * @returns one error per comment
 */
export function unreadVisibilityErrors(ctx: AnalysisContext, appPath: string): string[] {
  const errors: string[] = [];
  const root = appPath.replace(/\\/g, "/");
  for (const fileName of ctx.program.getSourceFileNames()) {
    if (!fileName.startsWith(root) || fileName.includes("/node_modules/") || /\.d\.[cm]?ts$/.test(fileName)) continue;
    const file = ctx.program.getSourceFile(fileName)!;
    if (!VISIBILITY_TAG.test(file.text)) continue;
    /**
     * Report the comments between two positions, except the one that is read.
     * @param from - start of the text
     * @param to - end of the text
     * @param place - what the comment is next to, for the message
     * @param read - the comment that is read
     */
    const report = (from: number, to: number, place: string, read?: Node) => {
      for (const comment of file.text.slice(from, to).matchAll(/\/\*\*[^]*?\*\//g)) {
        const tag = VISIBILITY_TAG.exec(comment[0])?.[1];
        const start = from + comment.index;
        if (!tag || (read && read.pos <= start && start < read.end)) continue;
        errors.push(
          `${fileName}: @${tag} is not read ${place}: TypeScript ignores this comment. ` +
            "Write it in the last comment above the attribute, on a line of its own"
        );
      }
    };
    /**
     * Report the comments around the members of a class, an interface or a type literal, then of the ones it holds.
     * @param node - the node
     */
    const visit = (node: Node): void => {
      const members: any[] = (node as any).members ?? [];
      const owner = (node as any).name?.text ?? "a type";
      for (const member of members) {
        // A constructor, an index signature: the comments before it, not the ones of its parameters
        const end = member.name?.end ?? member.pos + LEADING_COMMENTS.exec(file.text.slice(member.pos))![0].length;
        const name = member.name?.text;
        report(member.pos, end, name ? `before ${name} in ${owner}` : `in ${owner}`, member.jsDoc?.at(-1));
      }
      if (members.length) report(members.at(-1).end, node.end, `at the end of ${owner}`);
      node.forEachChild(child => {
        visit(child);
      });
    };
    visit(file);
  }
  return errors;
}
