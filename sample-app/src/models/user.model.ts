import { Binaries, Binary, CoreModel, OperationContext, User as WebdaUser } from "@webda/core";
import { ModelLink, ModelParent, ModelRelated } from "@webda/models";
import type { Company } from "./company.model.js";
import type Contact from "./contact.model.js";

/**
 * User model
 */
export class User extends WebdaUser {
  /**
   * Company the user belongs to
   */
  company: ModelParent<Company>;
  /**
   * User's display name
   */
  name: string;
  /**
   * Profile picture
   */
  profilePicture: Binary<{ width: number; height: number }>;
  /**
   * Images
   */
  images: Binaries;
  /**
   * Computers
   */
  computers: ModelRelated<Computer, User, "_user">;
  /**
   * Map of favorites contacts
   */
  contacts: ModelRelated<Contact, User, "owner">;

  /**
   * Filter attribute access, returning the value unchanged.
   *
   * @param key - the attribute name
   * @param value - the attribute value
   * @param mode - read or write access
   * @param context - the operation context
   * @returns the value unchanged
   */
  attributePermission(key: string, value: any, mode: "READ" | "WRITE", context?: OperationContext) {
    return value;
  }

  /**
   * Check whether the given action is allowed (always returns true).
   *
   * @param _ctx - the operation context
   * @param _action - the action to check
   * @returns true
   */
  async canAct(_ctx: OperationContext<any, any>, _action: string): Promise<string | boolean> {
    return true;
  }

  /**
   * This sample allows every action on every user: opt out of the self-only store filter inherited from the core User
   *
   * @returns null (no store filter)
   */
  static getPermissionQuery(): null {
    return null;
  }
}

/**
 * Computer implementation
 */
//@Expose()
export class Computer extends CoreModel {
  /**
   * User
   * @readOnly
   */
  _user: ModelParent<User>;
  /**
   * Loan to
   * @readOnly
   */
  _loanTo: ModelLink<User>;
  /**
   * Name
   */
  name: string;

  /**
   * The user owning the computer may do everything with it; the user it is loaned to may read it
   *
   * @param ctx - the operation context
   * @param action - the action to check
   * @param object - the computer, undefined for a static action (none here)
   * @returns true or the refusal reason
   */
  static canAct(ctx: OperationContext<any, any>, action: string, object?: Computer): string | boolean {
    const userId = ctx.getCurrentUserId();
    if (!userId || !object) {
      return "Login required";
    }
    if (object._user?.toString() === userId) {
      return true;
    }
    if (action === "get" && object._loanTo?.toString() === userId) {
      return true;
    }
    return "Not your computer";
  }
}
