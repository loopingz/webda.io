// Stand-in for @webda/models: discovery keys models off the package name.
export const WEBDA_STORAGE: unique symbol = Symbol.for("webda.storage");

export class Model {
  [WEBDA_STORAGE]: Record<string, any> = {};
}

export function defineCritical(type: { prototype: any }, names: readonly string[]): void {
  void type;
  void names;
}
