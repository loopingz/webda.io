import { Model } from "../models/index.js";
import Base from "./anonymous.js";
import { Action, Operation } from "./decorators.js";

const RULE = "userId = 'admin'";
const hidden = true;
const shared = { hidden: true };

/** @WebdaBehavior */
export class Approval {
  @Action({ hidden: true, permission: "userId = 'admin'", rest: false, graphql: false, grpc: false, mcp: false })
  closed() {}

  @Action({ rest: { route: "." }, mcp: { readOnly: true } })
  open() {}

  @Action({ rest: RULE, permission: RULE })
  unreadable() {}
}

/** @WebdaBehavior */
export class Silent {
  value: string;
}

/** @WebdaModel */
export class Plain extends Model {
  name: string;
}

/** @WebdaModel */
export class Task extends Model {
  approval: Approval;

  @Operation({ hidden: true, permission: "userId = 'admin'", rest: false, graphql: false, grpc: false, mcp: false })
  closed() {}

  @Operation({ hidden: false, permission: "userId = 'bob'", "grpc": { streaming: "server" }, graphql: { query: "t" } })
  static open() {}

  @Action
  bare() {}

  @Action()
  empty() {}
}

/**
 * Its inherited actions are reported once
 * @WebdaModel
 */
export class Unreadable extends Model {
  name: string;

  @Action({ hidden: RULE, permission: RULE, maxMfaAge: RULE, featureFlag: RULE })
  constants() {}

  @Action({ permission: " ", featureFlag: false, maxMfaAge: true, rest: true, graphql: true })
  values() {}

  @Action({ graphql: { query: RULE }, grpc: { ...shared }, mcp: { [RULE]: true } })
  static hints() {}

  @Action({ permission: `userId = '${RULE}'` })
  template() {}

  @Action({ hidden })
  shorthand() {}

  @Action({ ...shared })
  spread() {}

  @Action(shared)
  variable() {}

  @Action({ [RULE]: true })
  computed() {}

  // Not an access rule: the documentation only
  @Action({ description: RULE, summary: RULE })
  documentation() {}
}

/** @WebdaModel */
export class SubUnreadable extends Unreadable {}

/** @WebdaModel */
export class Derived extends Base {}

/** @WebdaModel */
export class DomainNames extends Model {
  name: string;

  @Operation({ hidden: true, permission: "userId = 'admin'" })
  delete() {}

  @Operation({ permission: RULE })
  static query() {}

  @Action({ name: "patch", rest: false, description: "Renamed" })
  change() {}

  // A route and a name of its own are not rules of the domain operation
  @Action({ rest: { path: "one" }, summary: "Open" })
  get() {}

  @Action({ name: "make", hidden: true })
  create() {}
}

/** @WebdaModel */
export class SubDomainNames extends DomainNames {}
