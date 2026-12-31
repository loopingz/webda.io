//import { UuidModel } from "./uuid.js";
import { type ModelClass, ModelLink, type PrimaryKeyType, UuidModel } from "@webda/models";
import { User } from "./user.model.js";
import { IOperationContext } from "../contexts/icontext.js";
import { bind } from "@webda/ql";

/**
 * Identifiers of the behaviors that hold binaries
 */
const BINARY_BEHAVIORS = ["Webda/Binary", "Webda/BinariesImpl"];

/**
 * Abstract class to define an object with an owner
 *
 * The owner is the user that created the object, set from the caller on create.
 * The owner is never taken from client input.
 */
export abstract class AbstractOwnerModel<T extends User> extends UuidModel {
  /**
   * Default owner of the object
   * @readOnly
   */
  _user: ModelLink<T>;
  /**
   * Define if the object is publicly readable
   * @default false
   */
  public?: boolean;

  /**
   * Get the owner model
   * @returns
   */
  abstract getOwnerModel(): ModelClass<T>;

  /**
   * Attributes never taken from client input by the DomainService (REST, gRPC, MCP) or GraphQL
   *
   * The caller context is available to a subclass that protects attributes from some callers only
   * (`static getProtectedAttributes(context?: IOperationContext)`)
   * @returns the attribute names
   */
  static getProtectedAttributes(): string[] {
    return ["_user"];
  }

  /**
   * Called by the DomainService (and GraphQL) on a new object built from client input, before the
   * `canAct(context, "create")` check and the save: the caller becomes the owner
   * @param context - the caller context
   */
  prepareCreate(context: IOperationContext): void {
    const userId = context?.getCurrentUserId();
    if (userId) {
      this.setOwner(userId as any);
    } else {
      // Never keep an owner the caller did not prove
      (this as { _user?: ModelLink<T> })._user = undefined;
    }
  }

  /**
   * Set object owner
   * @param uuid - the unique identifier
   */
  setOwner(uuid: PrimaryKeyType<T>): void {
    this._user ??= new ModelLink<T>(this.getOwnerModel()).set(uuid);
    this._user.set(uuid);
  }

  /**
   * Return the owner of the object
   *
   * Only the owner can do update to the object
   * @returns the result
   */
  getOwner(): ModelLink<T> {
    return this._user;
  }

  /**
   * Recipient of the sealed fields (`SealedField`): the owner by default, override to choose per field
   * @param field - sealed attribute name
   * @returns the recipient user id, undefined when there is no owner
   */
  getSealedRecipient(field: string): string | undefined | Promise<string | undefined> {
    return this.getOwner()?.getPrimaryKey()?.toString();
  }

  /**
   * Check if the current user can perform the given action based on ownership
   * @param context - the execution context
   * @param action - the action to check
   * @returns the result
   */
  async canAct(context: IOperationContext, action: string): Promise<string | boolean> {
    // Object is public: readable, binaries included (`<attribute>.download`, `.downloadUrl`, `.get`, `.getUrl`)
    if (this.public && (action === "get" || this.readsBinary(action))) {
      return true;
    } else if (!context.getCurrentUserId()) {
      return "You need to be logged in to access this object";
    } else if (!this.getOwner() && action !== "create") {
      return "Object does not have an owner";
    }
    // On create, the owner was set from the caller by prepareCreate: only the owner may create its objects
    return context.getCurrentUserId() === this.getOwner()?.toString();
  }

  /**
   * Whether an action has the name of a binary read (a behavior action of Binary/Binaries): `avatar.download`,
   * `photos.get`...
   *
   * Another behavior may name an action the same: {@link readsBinary} also checks the attribute.
   * @param action - the action name
   * @returns true for the names of the read actions of binary attributes
   */
  static isBinaryRead(action: string): boolean {
    return /^[^.]+\.(download|downloadUrl|get|getUrl)$/.test(action);
  }

  /**
   * Whether an action reads a binary of this object: a read action of an attribute the model declares as a `Binary`
   * or a `Binaries`
   *
   * The same action name on any other behavior (a `get` that returns a secret) is not a read of the public content.
   * A model whose binaries are held by a behavior of its own overrides it.
   * @param action - the action name
   * @returns true for the read actions of the binary attributes of the model
   */
  protected readsBinary(action: string): boolean {
    if (!AbstractOwnerModel.isBinaryRead(action)) {
      return false;
    }
    const attribute = action.substring(0, action.indexOf("."));
    const behaviors: { attribute: string; behavior: string }[] =
      (this.constructor as any).Metadata?.Relations?.behaviors ?? [];
    return behaviors.some(b => b.attribute === attribute && BINARY_BEHAVIORS.includes(b.behavior));
  }

  /**
   * Return a query to filter OwnerModel: the objects of the caller and the public ones
   *
   * The user id is bound as an escaped WebdaQL value, it can never change the query structure.
   *
   * Subclasses inherit this filter even when they override `canAct` (it fails closed: it can only hide rows). A
   * subclass whose `canAct` is more permissive overrides this method (returning `null` disables the store filter).
   *
   * @param context - the execution context
   * @returns the result
   */
  static getPermissionQuery(context?: IOperationContext): null | { partial: boolean; query: string } {
    if (!context) {
      return null;
    }
    const userId = context.getCurrentUserId();
    return {
      query: userId ? bind("_user = ? OR public = TRUE", [userId]) : "public = TRUE",
      partial: false
    };
  }
}

/**
 * Owner model implementation
 * @WebdaModel
 */
export class OwnerModel extends AbstractOwnerModel<User> {
  /**
   * Get the User model class used for ownership
   * @returns the result
   */
  getOwnerModel(): ModelClass<User> {
    return User;
  }
}
