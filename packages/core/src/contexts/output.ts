import { toPublicForm } from "@webda/models";

/**
 * Public form of a value sent to a client, the one every transport serializes: a value with `toDTO()` (a model) is
 * replaced by its DTO, which leaves its `@serverOnly` attributes out, wherever it is in the value: in an array, an
 * object, a class instance, or what a `toDTO()` or a `toJSON()` returns. Anything else has its JSON form
 *
 * The contexts apply it to everything they write: a model never reaches a client in its stored form.
 *
 * Call it within the operation context: a DTO may depend on the caller.
 * @param value - the operation result or a streamed chunk
 * @returns the value to write
 */
export function toOperationOutput(value: any): any {
  return toPublicForm(value);
}
