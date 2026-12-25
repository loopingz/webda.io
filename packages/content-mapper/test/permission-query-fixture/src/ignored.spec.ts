import { Operation } from "./decorators.js";

export class Ignored {
  @Operation({ permissionQuery: "role = 'admin'" })
  run() {}
}
