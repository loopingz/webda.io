import { CoreModel, Expose } from "@webda/core";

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
export class Static extends CoreModel {
  static Expose = { restrict: {} };
}

/** Exposed as its parent, which is reported */
export class SubRoot extends Root {}

@Expose({ restrict: { create: true } })
export class Closed extends CoreModel {}

/** Would inherit the restriction of its parent */
@Expose()
export class Reopened extends Closed {}

/** Not exposed, but a subclass is */
export abstract class Base extends CoreModel {}

@Expose()
export class City extends Base {}

export class Vault extends Base {}
