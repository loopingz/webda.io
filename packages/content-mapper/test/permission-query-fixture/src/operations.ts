import { Model } from "../models/index.js";
import { imported } from "./options.js";
import { Action, Command, Operation } from "./decorators.js";

const shared = { permissionQuery: "role = 'admin'" };
interface Options {
  permission?: string;
  permissionQuery?: string;
}
const optional: Options = { permissionQuery: "role = 'admin'" };

declare const external: Options;

/** Only the start of the application knows what it returns */
function computed(): Options {
  return {};
}

/** The type tells what it returns */
function declared(): { permissionQuery: string } {
  return { permissionQuery: "role = 'admin'" };
}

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

  @Operation(optional)
  optional() {}

  @Operation({ ...(optional as any) })
  optionalSpread() {}

  @Operation(imported)
  imported() {}

  @Operation({ ["permissionQuery"]: "role = 'admin'" } satisfies Options)
  quoted() {}

  @Operation(declared())
  declared() {}

  // The options can have it, and do not
  @Operation(computed())
  computed() {}

  @Operation({ permission: "role = 'admin'" })
  permission() {}

  @Operation(external)
  external() {}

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
