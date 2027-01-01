declare module "stream-buffers" {
  import type * as stream from "node:stream";

  /**
   * Options for WritableStreamBuffer
   */
  export interface WritableStreamBufferOptions extends stream.WritableOptions {
    /**
     * Initial buffer size in bytes
     */
    initialSize?: number | undefined;
    /**
     * Buffer growth increment in bytes
     */
    incrementAmount?: number | undefined;
  }

  /**
   * Writable stream that buffers written data in memory
   */
  export class WritableStreamBuffer extends stream.Writable {
    /**
     * Create a new WritableStreamBuffer
     * @param options - buffer sizing and stream options
     */
    constructor(options?: WritableStreamBufferOptions);
    /**
     * Current buffered size in bytes
     * @returns number of bytes currently stored
     */
    size(): number;
    /**
     * Allocated capacity in bytes
     * @returns current buffer capacity
     */
    maxSize(): number;
    /**
     * Consume and return buffered bytes
     * @param length - optional maximum number of bytes to read
     * @returns buffer of contents or false when empty
     */
    getContents(length?: number): Buffer | false;
    /**
     * Consume and return buffered bytes as a string
     * @param encoding - character encoding
     * @param length - optional maximum number of bytes to read
     * @returns string of contents or false when empty
     */
    getContentsAsString(encoding?: string, length?: number): string | false;
  }

  /**
   * Options for ReadableStreamBuffer
   */
  export interface ReadableStreamBufferOptions extends stream.ReadableOptions {
    /**
     * Push frequency in milliseconds
     */
    frequency?: number | undefined;
    /**
     * Chunk size in bytes
     */
    chunkSize?: number | undefined;
    /**
     * Initial buffer size in bytes
     */
    initialSize?: number | undefined;
    /**
     * Buffer growth increment in bytes
     */
    incrementAmount?: number | undefined;
  }

  /**
   * Readable stream backed by an in-memory buffer
   */
  export class ReadableStreamBuffer extends stream.Readable {
    /**
     * Create a new ReadableStreamBuffer
     * @param options - chunking, sizing, and stream options
     */
    constructor(options?: ReadableStreamBufferOptions);
    /**
     * Append data to the readable buffer
     * @param data - data to append
     * @param encoding - optional encoding when data is a string
     */
    put(data: string | Buffer, encoding?: string): void;
    /**
     * Signal end of input on the buffer
     */
    stop(): void;
    /**
     * Current buffered size in bytes
     * @returns number of bytes currently stored
     */
    size(): number;
    /**
     * Allocated capacity in bytes
     * @returns current buffer capacity
     */
    maxSize(): number;
  }

  export const DEFAULT_INITIAL_SIZE: number;
  export const DEFAULT_INCREMENT_AMOUNT: number;
  export const DEFAULT_FREQUENCY: number;
  export const DEFAULT_CHUNK_SIZE: number;
}
