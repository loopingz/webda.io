import { Model } from "../models/index.js";
import { Action, Command, Operation } from "./decorators.js";

const shared = { permissionQuery: "role = 'admin'" };
const typed: { permission?: string; permissionQuery?: string } = { permission: "role = 'admin'" };

export class Tasks {
  @Operation({ permissionQuery: "role = 'admin'" })
  literal() {}

  @Operation({ permission: "role = 'admin'", ...shared })
  spread() {}

  @Operation(shared)
  variable() {}

  @Operation({ permissionQuery: "role = 'admin'" } as any)
  cast() {}

  // The options can have it, and do not
  @Operation({ permission: "role = 'admin'" })
  permission() {}

  @Operation(typed)
  typed() {}

  // Of another decorator
  @Command({ permissionQuery: "role = 'admin'" })
  @Operation()
  empty() {}

  @Operation
  bare() {}

  plain() {}
}

/** @WebdaModel */
export class Task extends Model {
  name: string;

  @Action({ permissionQuery: "role = 'admin'" })
  static run() {}
}

export default class {
  @Operation({ permissionQuery: "role = 'admin'" })
  anonymous() {}
}
