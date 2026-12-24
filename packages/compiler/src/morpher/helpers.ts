import { ClassDeclaration, Node, Project, SourceFile, SyntaxKind } from "ts-morph";

/** A range of text to replace */
export type TextEdit = { start: number; end: number; text: string };

/**
 * Whether a node comes from a Webda package: one of its files or an ambient declaration of its module
 * @param node - declaration to check
 * @returns true when Webda declares it
 */
export function isWebda(node: Node): boolean {
  return (
    node.getSourceFile().getFilePath().includes("/@webda/") ||
    node.getAncestors().some(parent => Node.isModuleDeclaration(parent) && /^["']@webda\//.test(parent.getName()))
  );
}

/**
 * Get a class and its parents
 * @param cls - class to start from
 * @returns the class first, then its parents
 */
export function getHierarchy(cls: ClassDeclaration): ClassDeclaration[] {
  const hierarchy: ClassDeclaration[] = [];
  for (let current: ClassDeclaration | undefined = cls; current && !hierarchy.includes(current);) {
    hierarchy.push(current);
    current = current.getBaseClass();
  }
  return hierarchy;
}

/**
 * Create a function that finds, among the subclasses of a class, one matching a condition.
 *
 * The classes of a project are read once, on the first call: the files must not be renamed in between.
 * @param matches - condition on the subclass
 * @returns a function from a class to the name of a matching subclass declared by the application
 */
export function createSubclassLookup(
  matches: (cls: ClassDeclaration) => boolean
): (cls: ClassDeclaration) => string | undefined {
  // Keys and not nodes: a node can be forgotten while the files are updated
  const projects = new WeakMap<Project, Map<string, string>>();
  const getKey = (cls: ClassDeclaration) => `${cls.getSourceFile().getFilePath()}:${cls.getName()}`;

  return cls => {
    const project = cls.getProject();
    let subclasses = projects.get(project);
    if (!subclasses) {
      subclasses = new Map();
      projects.set(project, subclasses);
      const classes = project.getSourceFiles().flatMap(file => file.getDescendantsOfKind(SyntaxKind.ClassDeclaration));
      for (const candidate of classes) {
        if (isWebda(candidate) || !matches(candidate)) continue;
        for (const parent of getHierarchy(candidate).slice(1)) {
          const key = getKey(parent);
          if (!subclasses.has(key)) subclasses.set(key, candidate.getName() ?? "an anonymous class");
        }
      }
    }
    return subclasses.get(getKey(cls));
  };
}

/**
 * Replace ranges of a file. Its nodes are forgotten: read them again afterwards.
 * @param sourceFile - file to update
 * @param edits - ranges to replace, that do not overlap
 */
export function applyEdits(sourceFile: SourceFile, edits: TextEdit[]): void {
  if (!edits.length) return;
  sourceFile.replaceWithText(
    [...edits]
      .sort((a, b) => b.start - a.start)
      .reduce(
        (content, { start, end, text }) => content.slice(0, start) + text + content.slice(end),
        sourceFile.getFullText()
      )
  );
}
