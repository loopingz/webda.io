import { Email, UuidModel } from "@webda/models";

/**
 * Test-only model with `Email` attributes, whose accessors the content mapper generates
 * @WebdaModel WebdaTest/EmailFixture
 * @WebdaIgnore
 */
export class EmailFixture extends UuidModel {
  /** Optional address */
  email?: Email;
  /** Address that can be set to null */
  backup?: Email | null;
  /** Addresses held in an array: no accessor */
  others?: Email[];
  /** Address held in a nested object: no accessor */
  contact?: { email: Email };

  /**
   * @returns true: the operations of the spec are open to anyone
   */
  static canAct(): boolean {
    return true;
  }

  /**
   * @returns true: see the static method
   */
  async canAct(): Promise<boolean> {
    return true;
  }
}

/**
 * Test-only model assigning its data in its constructor, as `User` and `Ident` do
 * @WebdaModel WebdaTest/AssignedEmailFixture
 * @WebdaIgnore
 */
export class AssignedEmailFixture extends UuidModel {
  /** Optional address */
  email?: Email;

  /**
   * @param data - initial values
   */
  constructor(data?: any) {
    super(data);
    Object.assign(this, data);
  }

  /** Fails any load of a row holding it */
  set explode(_value: unknown) {
    throw new Error("explode");
  }
}
