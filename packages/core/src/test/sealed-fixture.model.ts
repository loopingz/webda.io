import type { Settable } from "@webda/models";
import { OwnerModel } from "../models/ownermodel.model.js";
import { SealedField } from "../models/sealed.model.js";

/**
 * Test-only model holding sealed fields
 *
 * `content` is sealed to the owner (default recipient), `review` to the `reviewer` user.
 * @WebdaModel WebdaTest/SealedNote
 * @WebdaIgnore
 */
export class SealedNote extends OwnerModel {
  /** Sealed to the owner */
  content: SealedField<{ title: string; body: string }>;
  /** Sealed to the reviewer */
  review: SealedField<string>;
  /** Recipient of `review` */
  reviewer?: string;

  /** @param data - initial data */
  constructor(data?: Settable<SealedNote>) {
    super(data);
    // Raw stored data (or none) becomes SealedField behaviors linked to this record when the constructor ends
    Object.assign(this, data);
  }

  /**
   * @param field - sealed attribute
   * @returns the reviewer for `review`, the owner otherwise
   */
  getSealedRecipient(field: string): string | undefined | Promise<string | undefined> {
    return field === "review" ? this.reviewer : super.getSealedRecipient(field);
  }
}
