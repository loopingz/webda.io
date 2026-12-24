import { CoreModel, Expose, ModelParent, Restrict } from "@webda/core";

const restrict = { create: true };
const CREATE = "create";

@Expose({ root: true })
export class Root extends CoreModel {}

@Expose({ restrict })
export class Shorthand extends CoreModel {}

@Expose({ restrict: { ...restrict } })
export class Spread extends CoreModel {}

@Expose({ restrict: { [CREATE]: true } })
export class Computed extends CoreModel {}

@Expose({ restrict: { create: CREATE !== undefined } })
export class Expression extends CoreModel {}

@Expose({ restrict: { archive: true } })
export class Unknown extends CoreModel {}

@Expose(restrict as any)
export class Variable extends CoreModel {}

/** Nothing would fail the build: a @Restrict does */
@Restrict("TODO: decide what Webda 4 exposes of this class")
export class Static extends CoreModel {
  static Expose = { restrict: {} };
}

/** Exposed as its parent, which is reported */
export class SubRoot extends Root {}

@Restrict("create")
export class Closed extends CoreModel {}

/** Would inherit the restriction of its parent */
@Expose()
export class Reopened extends Closed {}

/** Not exposed, but a subclass is */
@Restrict("TODO: decide what Webda 4 exposes of this class")
export abstract class Base extends CoreModel {}

export class City extends Base {}

@Restrict
export class Vault extends Base {}

/** Nested under a root of the domain */
export class RootItem extends CoreModel {
  root: ModelParent<Root>;
}

/** Nothing tells what its parent is */
@Expose()
export class Lost extends CoreModel {
  parent: ModelParent<Missing>;
}

/** Same, without a decorator to leave in place */
@Restrict("TODO: decide what Webda 4 exposes of this class")
export class SubCity extends City {
  parent: ModelParent<Missing>;
}

/** Not a class of the project, nor one of a package */
export class Orphan extends Missing {}
