import { isUtf8 } from "node:buffer";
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

/**
 * Take the content of a response as text when it is text
 * @param content - the content
 * @returns a string, or the content itself when it is not UTF-8: decoding it would lose bytes
 */
export function textOrBytes(content: Buffer): string | Buffer {
  return isUtf8(content) ? content.toString() : content;
}
