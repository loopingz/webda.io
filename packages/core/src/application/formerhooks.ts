import { useLog } from "../loggers/hooks.js";

/**
 * The methods of a model that Webda 3 called and that nothing calls anymore, with what replaces them
 *
 * `@webda/content-mapper` has the same list, to warn when the application is built.
 */
export const FORMER_MODEL_HOOKS: Readonly<Record<string, string>> = {
  attributePermission: "getProtectedAttributes(context) for the writes and toDTO() for the reads",
  validate: "the schema, canAct(), or a listener of Create, Update and Patch that throws",
  checkAct: "canAct()",
  _onSave: "a listener of Create, or prepareCreate(context) when a client creates the object",
  _onSaved: "a listener of Created",
  _onUpdate: "a listener of Update and Patch",
  _onUpdated: "a listener of Updated and Patched",
  _onGet: "toDTO() for what a client reads, asynchronous when it reads other objects; nothing is called otherwise",
  _onDelete: "a listener of Delete",
  _onDeleted: "a listener of Deleted",
  toStoredJSON: "@serverOnly for what clients must not read, or a serializer for another stored form"
};

/**
 * Whether a class gives a function to its objects under a name: a method, or an attribute such as `validate = () => {}`
 *
 * The attributes only exist on the objects, and creating one could have effects: they are read in the source of the
 * class.
 * @param clazz - the class
 * @param name - the name
 * @returns true when it declares one
 */
function declaresFunction(clazz: any, name: string): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(clazz.prototype, name);
  if (descriptor) {
    return typeof descriptor.value === "function";
  }
  const source = Function.prototype.toString.call(clazz);
  if (!source.includes(name)) {
    return false;
  }
  const value = String.raw`\s*(?:async\s*)?(?:function\b|\([^()]*\)\s*=>|[\w$]+\s*=>)`;
  // A field, an assignment of the constructor, or the helper that a compiler calls for a field
  const declaration = String.raw`(?:[;{}]\s*|\bthis\.)${name}\s*=${value}|\(this,\s*["']${name}["'],${value}`;
  return new RegExp(declaration).test(source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, ""));
}

/**
 * Warn about the models that declare a method only Webda 3 called: what it protected or filled is open
 *
 * An operation of that name is called, it is not reported.
 * @param models - the model classes
 */
export function warnFormerModelHooks(models: Iterable<any>): void {
  const checked = new Set<any>();
  for (const model of models) {
    for (
      let clazz = model;
      typeof clazz === "function" && clazz.prototype && !checked.has(clazz);
      clazz = Object.getPrototypeOf(clazz)
    ) {
      checked.add(clazz);
      const metadata = Object.hasOwn(clazz, "Metadata") ? clazz.Metadata : undefined;
      const operations = Object.entries<any>(clazz.Metadata?.Actions ?? {}).map(
        ([name, action]) => action?.handler ?? name
      );
      const hooks = Object.keys(FORMER_MODEL_HOOKS).filter(
        hook => !operations.includes(hook) && declaresFunction(clazz, hook)
      );
      for (const hook of hooks) {
        useLog(
          "WARN",
          `${metadata?.Identifier ?? clazz.name}.${hook}() is a hook of Webda 3 that is never called. ` +
            `Use ${FORMER_MODEL_HOOKS[hook]}`
        );
      }
    }
  }
}
