import { Model } from "@webda/models";
import type { IOperationContext } from "../contexts/icontext.js";
import { refreshSessionRoles } from "../contexts/sessionroles.js";
import * as WebdaError from "../errors/errors.js";

/** Model with role-based access control, mapping actions to required roles */
abstract class RoleModel extends Model {
  abstract getRolesMap(): { [key: string]: string };

  /**
   * Whether actions without an explicit role mapping are allowed
   * @returns true if the condition is met
   */
  isPermissive(): boolean {
    return false;
  }

  /**
   * Get the roles of the current user: read from the user, not from what an earlier request left in the session
   * @param ctx - the operation context
   * @returns the result
   */
  async getRoles(ctx: IOperationContext) {
    if (!ctx.getCurrentUserId()) {
      throw new WebdaError.Forbidden("No user");
    }
    const roles = await refreshSessionRoles(ctx);
    if (!roles) {
      throw new WebdaError.Forbidden("No user");
    }
    return roles;
  }

  /**
   * Check if the user has the required role for the given action
   * @param context - the execution context
   * @param action - the action to check
   * @returns the result
   */
  async canAct(context: IOperationContext, action: string): Promise<string | boolean> {
    // If this action doesn't require role
    if (!this.getRolesMap()[action]) {
      if (this.isPermissive()) {
        return true;
      }
      return "No permission for this action defined";
    }
    const roles = await this.getRoles(context);
    if (roles.indexOf(this.getRolesMap()[action]) >= 0) {
      return true;
    }
    return "No permission";
  }
}

export { RoleModel };
