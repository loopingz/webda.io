import { IOperationContext } from "./icontext.js";
import { Readable, Writable } from "stream";
import { WritableStreamBuffer } from "stream-buffers";
import { Session } from "../session/session.js";
import { NotEnumerable, JSONUtils } from "@webda/utils";
import { DEFAULT_SANITIZE_OPTIONS, sanitizeInputWith, type SanitizeInputOptions } from "./sanitize.js";
import { useLog } from "../loggers/hooks.js";
import { runAsSystem } from "./execution.js";
import { textOrBytes, toOperationOutput } from "./output.js";
import { IUser } from "../models/types.js";
import { useUserResolver } from "../core/hooks.js";
import { OPERATION_SCOPED_EXTENSIONS, useOperationScope } from "./operationscope.js";

/**
 * OperationInput
 */
export type OperationInput<T = any, U = any> = {
  input: T;
  parameters: U;
};
/**
 * OperationContext is used when call to an operation
 *
 * @param T type of input for this context
 * @param U type of output for this context
 * @param P type of parameters for this context
 */
export class OperationContext<Input = any, Parameters = any, Output = any> extends IOperationContext<
  Input,
  Parameters,
  Output
> {
  /**
   * Session
   */
  protected session: Session;
  /**
   * Contain the sanitized request body if computed
   */
  protected _sanitized: any;
  /**
   * The last body read is not JSON
   */
  private _invalidInput = false;
  /**
   * The sanitization modes (path and mode) the cached body was sanitized with, null when the input was cleared
   */
  protected _modes: string | null | undefined;

  /**
   * Output
   */
  protected _body?: string | Buffer;

  /**
   * Loaded user if exist
   */
  private user?: IUser;
  /**
   * Id of the user `user` was read for
   */
  private userOf?: string;

  /**
   * Parameters
   */
  parameters: Parameters;

  /**
   * @ignore
   * Used by Webda framework to set the body, session and output stream if known
   */
  constructor(stream?: Writable) {
    super();
    this.extensions = {};
    this._promises = [];
    this._body = undefined;
    if (stream === undefined) {
      this.createStream();
    } else {
      this._stream = stream;
    }
    this.parameters = <any>{};
  }

  /**
   * Set the session
   * @param session - the session object
   */
  setSession(session: Session): void {
    this.session = session;
  }
  /**
   * Output stream
   */
  @NotEnumerable
  _stream: Writable;
  /**
   * What was read from the in-memory output stream
   */
  @NotEnumerable
  private _streamed?: Buffer;
  /**
   * Get an extension of the context
   *
   * What describes the operation that runs (`operation`, `operationContext`, its resolved input and its declared
   * subject) is the one of the operation of the current execution: two operations called at the same time on this
   * context each read their own.
   * @param name of the extension
   * @returns extension object
   */
  public getExtension<K = any>(name: string): K {
    const scope = OPERATION_SCOPED_EXTENSIONS.has(name) ? useOperationScope(this) : undefined;
    if (scope && (scope.depth > 0 || Object.hasOwn(scope.values, name))) {
      return <K>scope.values[name];
    }
    return <K>this.extensions[name];
  }

  /**
   * Get one parameter
   * @param name - the name to use
   * @param defaultValue - the default value
   * @returns the result
   */
  public parameter(name: string, defaultValue: any = undefined): any {
    return (this.getParameters() as Record<string, any>)[name] ?? defaultValue;
  }

  /**
   * Get the parameters
   * @returns the result
   */
  public getParameters(): Parameters {
    return this.parameters;
  }

  /**
   * Set the parameters
   * @param params - the service parameters
   */
  public setParameters(params: Parameters) {
    this.parameters = params;
  }

  /**
   * Set the extension
   * @param name to add
   * @param extension object to store
   * @returns this for chaining
   */
  public setExtension(name: string, extension: any): this {
    const scope = OPERATION_SCOPED_EXTENSIONS.has(name) ? useOperationScope(this) : undefined;
    if (scope) {
      scope.values[name] = extension;
      // The operation its transport called leaves what it set on the context: it is read once the call returned
      if (scope.depth > 0) return this;
    }
    this.extensions[name] = extension;
    return this;
  }

  /**
   * Register a promise with the context
   * @param promise - the promise to add
   */
  addAsyncRequest(promise: Promise<any>) {
    this._promises.push(promise);
  }

  /**
   * Get output as string, if a OutputStream is provided it will returned null
   * @returns the result string
   */
  getOutput(): string | undefined {
    const streamed = this.getStreamedOutput();
    if (streamed) {
      return streamed.toString();
    }
    return Buffer.isBuffer(this._body) ? this._body.toString() : this._body;
  }

  /**
   * Read what was written to the in-memory output stream
   *
   * Reading the stream empties it: what is read is kept, so the output can be read again, by a check then by the
   * transport for example.
   * @returns everything written to the stream so far, undefined when it is not in memory or when nothing was written
   */
  protected getStreamedOutput(): Buffer | undefined {
    const stream = this._stream;
    if (stream instanceof WritableStreamBuffer && (<WritableStreamBuffer>stream).size()) {
      const contents = <Buffer>(<WritableStreamBuffer>stream).getContents();
      this._streamed = this._streamed ? Buffer.concat([this._streamed, contents]) : contents;
    }
    return this._streamed;
  }

  /**
   * Ensure the whole execution is finished
   */
  async end() {
    await Promise.all(this._promises);
  }

  /**
   * Whether the input is the body of an HTTP request, which only completes the values of its URL
   *
   * Otherwise the input is a message with all the values of the operation (gRPC, GraphQL, job...).
   * @returns true for an HTTP request
   */
  hasRequestBody(): boolean {
    return false;
  }

  /**
   * Whether the last `getInput()` ignored a body that is not JSON: it gave its default value, as without a body
   * @returns true when there is such a body
   */
  hasInvalidInput(): boolean {
    return this._invalidInput;
  }

  /**
   * Remove the input
   */
  clearInput() {
    this._sanitized = {};
    this._invalidInput = false;
    // A cleared input stays cleared, whatever the modes the next reader asks for
    this._modes = null;
  }

  /**
   * Get the sanitized input body, caching the result after the first call
   *
   * Every string is HTML-sanitized, except:
   * - with `raw: true`, nothing is (the parsed body is returned as received, and not cached);
   * - with `raw: [paths]`, the values of these keys, whatever they hold;
   * - with `modes: { path: mode }`, the strings at these paths (`*` for any array index or object key), sanitized
   *   with their mode (`none`, `html`, `markdown`): what an operation input schema declares with `x-webda-sanitize`.
   *
   * The body is read again when `raw` is given, or when `modes` differs from the one of the cached body: a change
   * made to a body read before is lost, so read it once with the options you need.
   * @param sanitizedOptions - the sanitized options
   * @returns the result
   */
  async getInput(
    sanitizedOptions: SanitizeInputOptions & { defaultValue?: any } = DEFAULT_SANITIZE_OPTIONS
  ): Promise<Input> {
    // The mode is part of the key: the same path sanitized another way is another body
    const modes = JSON.stringify(Object.entries(sanitizedOptions.modes ?? {}).sort());
    const sameModes = sanitizedOptions.modes === undefined || this._modes === null || this._modes === modes;
    if (this._sanitized && !sanitizedOptions.raw && sameModes) {
      return this._sanitized;
    }
    let data: string | undefined;
    this._invalidInput = false;
    try {
      data = await this.getRawInputAsString();
      if (sanitizedOptions.raw === true) {
        return JSON.parse(data || sanitizedOptions.defaultValue);
      }
      this._modes = Array.isArray(sanitizedOptions.raw) ? undefined : modes;
      if (!data || data.length === 0) {
        this._sanitized = sanitizedOptions.defaultValue;
        return this._sanitized;
      }
      this._sanitized = await sanitizeInputWith(JSON.parse(data), sanitizedOptions, this);
    } catch (err) {
      // A body that cannot be read is never taken for an absent one
      if (!(err instanceof SyntaxError)) {
        throw err;
      }
      // Never log the body: it is client data, possibly large or sensitive
      useLog("WARN", "Request body is not valid JSON, ignored");
      this._invalidInput = Boolean(data?.trim());
      this._sanitized = sanitizedOptions.defaultValue;
    }
    return this._sanitized;
  }

  /**
   * By default empty
   * @param limit - the maximum count
   * @param timeout - the timeout in milliseconds
   * @param encoding - the encoding to use
   * @returns the result string
   */
  async getRawInputAsString(limit?: number, timeout?: number, encoding?: BufferEncoding): Promise<string> {
    return (await this.getRawInput(limit, timeout)).toString(encoding);
  }

  /**
   * @override
   */
  async getRawInput(_limit?: number, _timeout?: number): Promise<Buffer> {
    return Buffer.from("");
  }

  /**
   * @override
   */
  getRawStream(): Readable | undefined {
    return undefined;
  }

  /**
   * Get the HTTP stream to output raw data
   * @returns {*} the result
   */
  async getOutputStream() {
    await this.flushHeaders();
    return this._stream;
  }

  /**
   * Get linked session
   * @returns the result
   */
  public getSession<K = Session>(): K {
    return <K>(<unknown>this.session);
  }

  /**
   * Create and assign a new empty session
   * @returns the result
   */
  newSession(): Session {
    this.session = new Session();
    return this.session;
  }

  /**
   * Remove sanitized body
   */
  public reinit() {
    this._sanitized = undefined;
    this._modes = undefined;
    if (!this._stream || this._stream instanceof WritableStreamBuffer) {
      this.createStream();
    }
  }

  /**
   * Create a buffer stream
   */
  createStream() {
    this._streamed = undefined;
    this._stream = new WritableStreamBuffer({
      initialSize: 100 * 1024,
      incrementAmount: 100 * 1024
    });
  }

  /**
   * Remove everything that was about to be sent
   */
  public resetResponse() {
    this._body = undefined;
    if (this._stream instanceof WritableStreamBuffer) {
      this.createStream();
    }
  }

  /**
   * Write data to the client
   *
   * @param output If it is an object it will be serialized as JSON, the models in it as their DTO (`toDTO()`, without their `@serverOnly` attributes), if it is a String it will be appended to the result, if it is a buffer it will replace the result
   * @param ...args any arguments to pass to the toPublicJSON method
   * @param _encoding - the encoding to use
   * @param _cb - the callback function
   * @returns false when there is nothing to write (`undefined` or `null`): `0`, `false` and `""` are written
   */
  public write(output: Output, _encoding?: string, _cb?: (error: Error) => void): boolean {
    if (output === undefined || output === null) {
      return false;
    }
    if (typeof output === "object" && !(output instanceof Buffer)) {
      this._body = JSONUtils.stringify(toOperationOutput(output), undefined, 0);
    } else if (typeof output == "string") {
      if (this._body == undefined) {
        this._body = "";
      }
      this._body += output;
    } else {
      this._body = Buffer.isBuffer(output) ? textOrBytes(output) : output.toString();
    }
    return true;
  }

  /**
   * Resolves when the client can take more streamed output. callOperation awaits it whenever write() returned
   * false; transports with a real connection override it (backpressure, cancellation).
   * @returns when more output can be written
   */
  async drained(): Promise<void> {
    // In-memory output never fills up
  }

  /**
   * Initialize the operation context
   * @returns this for chaining
   */
  async init(): Promise<this> {
    return this;
  }

  /**
   * Get the current user from session
   * @param refresh - whether to refresh
   * @returns the result
   */
  async getCurrentUser<K extends IUser>(refresh: boolean = false): Promise<K | undefined> {
    const userId = this.getCurrentUserId();
    if (!userId) {
      return undefined;
    }
    // Caching the answer, for the user it was read for
    if (!this.user || refresh || (this.userOf !== undefined && this.userOf !== userId)) {
      await runAsSystem(async () => {
        this.user = await useUserResolver().resolve(userId);
      });
      this.userOf = userId;
    }
    return <K | undefined>this.user;
  }

  /**
   * How the call came in: what its transport set as the `transport` extension (`http`, `graphql`, `grpc`, `mcp`,
   * `cli`, `cron`, `async`...), `internal` for a call made by code
   * @returns the name of the transport
   */
  getTransport(): string {
    return this.getExtension("transport") ?? "internal";
  }

  /**
   * Get the current user id from session
   *
   * A session waiting for its second factor (`mfa: "pending"`) is not logged: it has no current user. Code that needs
   * the pending user reads `getSession().userId`.
   * @returns the result
   */
  getCurrentUserId() {
    if (this.session && this.session.mfa !== "pending") {
      return this.session.userId;
    }
    return undefined;
  }
}
