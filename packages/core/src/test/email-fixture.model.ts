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
}
