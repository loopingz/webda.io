declare module "mime-types" {
  /**
   * Lookup the content-type associated with a file or extension.
   * @param filenameOrExt - filename or extension
   * @returns the MIME type or false if unknown
   */
  export function lookup(filenameOrExt: string): string | false;

  /**
   * Create a full content-type header given a content-type or extension.
   * @param filenameOrExt - content-type or extension
   * @returns the full content-type header or false if unknown
   */
  export function contentType(filenameOrExt: string): string | false;

  /**
   * Get the default extension for a content-type.
   * @param typeString - content-type string
   * @returns the extension or false if unknown
   */
  export function extension(typeString: string): string | false;

  /**
   * Lookup the implied default charset of a content-type.
   * @param typeString - content-type string
   * @returns the charset or false if unknown
   */
  export function charset(typeString: string): string | false;
}
