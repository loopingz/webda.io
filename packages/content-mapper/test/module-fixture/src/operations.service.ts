import { Action, Command, Operation } from "./decorators.js";

const ADMIN = "role = 'admin'";
const DELAY = 600;
const OPTIONS = { permission: ADMIN };
const permission = ADMIN;
const isHidden: boolean = Math.random() > 2;

/** The operations a service inherits are its own too. */
export class OperationsBase {
  @Operation({ permission: "role = 'base'" })
  inherited() {}
}

export class Operations extends OperationsBase {
  @Operation
  bare() {}

  @Operation()
  empty() {}

  // The options without effect on the access are not recorded
  @Operation({ summary: "Open", rest: { method: "get", path: "open" }, graphql: { query: "open" }, mcp: true })
  open() {}

  @Operation({
    permission: "role = 'hr'",
    hidden: true,
    maxMfaAge: "10m",
    featureFlag: true,
    rest: false,
    graphql: false,
    grpc: false,
    mcp: false
  })
  literals() {}

  @Action({ "permission": ADMIN, maxMfaAge: DELAY, hidden: false })
  constants() {}

  @Operation({ permission: `${ADMIN} OR role = 'hr'` })
  template() {}

  @Operation({ permission: process.env.PERMISSION, hidden: isHidden })
  computed() {}

  @Operation({ permission })
  shorthand() {}

  @Operation({ ...OPTIONS, summary: "Spread" })
  spread() {}

  @Operation(OPTIONS)
  variable() {}

  @Command("not-an-operation")
  command() {}
}
