// This file should not be exported in the library as it should only be used by CoreModel
import { Writable } from "node:stream";

import { HttpContext } from "./httpcontext.js";
import { NotEnumerable } from "@webda/utils";
import { PipelineOptions } from "node:stream/promises";

/**
 * Context is the object that will be passed to the services
 */
export abstract class Context {
  /**
   * Get the session linked to the context if exists
   */
  abstract getSession(): any;
  /**
   * Get the caches linked to the context
   */
  caches: any;
  /**
   * Allow extensions
   */
  protected extensions: { [key: string]: any };

  /**
   * Store response headers
   */
  private responseHeaders: Record<string, string | number | string[]> = {};
  /**
   * Contain all registered promises to this context
   */
  @NotEnumerable
  _promises: Promise<any>[];
  /**
   * If the headers were flushed
   */
  protected flushed: boolean = false;

  /**
   * Whether this is the global (non-request-scoped) context
   * @returns true if the condition is met
   */
  isGlobalContext(): boolean {
    return false;
  }

  /**
   * What can be logged of this context: neither its session, its input nor its output
   *
   * It is not its JSON form: what stores or compares contexts would take two callers for the same one
   * @returns the kind of context
   */
  toLog(): { [key: string]: unknown } {
    return { context: this.constructor.name };
  }

  /**
   * What `util.inspect`, and so a logger, shows of this context
   * @returns see toLog
   */
  [Symbol.for("nodejs.util.inspect.custom")]() {
    return this.toLog();
  }

  /**
   * Get current user id
   */
  abstract getCurrentUserId(): string | "system" | undefined;

  /**
   * Register a promise with the context
   * @param promise - the promise to add
   */
  registerPromise(promise: Promise<any>) {
    this._promises.push(promise);
  }
  /**
   * Get an extension of the context
   * @param name of the extension
   * @returns extension object
   */
  public getExtension<K = any>(name: string): K {
    return <K>this.extensions[name];
  }
  /**
   * Set the extension
   * @param name to add
   * @param extension object to store
   * @returns this for chaining
   */
  public setExtension(name: string, extension: any): this {
    this.extensions[name] = extension;
    return this;
  }
  /**
   * Ensure the whole execution is finished
   */
  async end() {
    await Promise.all(this._promises);
    await this.flushHeaders();
  }
  /**
   * Return the user
   *
   * This method is not typed to avoid circular dependencies
   * @returns
   */
  abstract getCurrentUser(): Promise<any | undefined> | undefined;
  /**
   * Can be used to init the context if needed
   * Reading from the input or reaching to a db
   * @returns this for chaining
   */
  async init(): Promise<this> {
    return this;
  }
  /**
   * Set a header in the response
   * @param name - the name to use
   * @param value - the value to set
   */
  setHeader(name: string, value: string | number | string[]) {
    if (this.flushed) {
      throw new Error("Headers have been sent already");
    }
    this.responseHeaders[name] = value;
  }

  /**
   * For easier compatibility with WebContext
   * On OperationContext this call is simply ignored
   * @param _code - the status code
   */
  writeHead(_code: number, headers: { [key: string]: string | number | string[] }) {
    // Do nothing
    Object.entries(headers).forEach(([key, value]) => {
      this.setHeader(key, value);
    });
  }

  /**
   * Get current response headers
   * @returns the result
   */
  getResponseHeaders(): any {
    return this.responseHeaders;
  }

  /**
   * Send the headers to the client
   */
  async flushHeaders() {
    if (this.flushed) {
      return;
    }
    this.responseHeaders = {};
    this.flushed = true;
  }

  /**
   * Pipeline streams into the output stream
   *
   * @see https://nodejs.org/api/stream.html#streampipelinestreams-options
   * @param stream1 - the first stream
   * @param streams - additional streams
   */
  async pipeline(
    stream1: NodeJS.ReadableStream,
    ...streams: Array<NodeJS.ReadWriteStream | PipelineOptions>
  ): Promise<void> {
    const isPipelineOptions = (arg: NodeJS.ReadWriteStream | PipelineOptions): arg is PipelineOptions =>
      (arg as NodeJS.ReadWriteStream).writable === undefined;
    const item = streams.pop();
    const sources: NodeJS.ReadableStream[] = [
      stream1,
      ...(item !== undefined && !isPipelineOptions(item)
        ? [...(<Array<NodeJS.ReadWriteStream>>streams), item as NodeJS.ReadWriteStream]
        : <Array<NodeJS.ReadWriteStream>>streams)
    ];
    // Once nothing reads the sources they would stay open, with their file or connection
    const release = () => sources.forEach(source => (source as any).destroy?.());
    // A stream that fails without a listener is an uncaught exception, while the headers are sent too
    let failure: { err: any } | undefined;
    sources.forEach(source => source.on("error", err => (failure ??= { err })));
    let output: Writable;
    try {
      output = await this.getOutputStream();
    } catch (err) {
      release();
      throw err;
    }
    // Use pipe() instead of stream/promises.pipeline() to avoid
    // ERR_STREAM_PREMATURE_CLOSE unhandled rejections with ServerResponse
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (complete: () => void) => {
        if (settled) return;
        settled = true;
        // Whatever the outcome: `finish` does not mean sent, an HTTP/2 response emits it when its client cancels too
        release();
        complete();
      };
      const fail = (err: any) => settle(() => reject(err));
      const closedEarly = () => fail(new Error("A stream of the pipeline closed before its end"));
      if (failure) {
        return fail(failure.err);
      }
      // The client left before the pipeline started: `close` is not emitted again
      if (output.destroyed || (output as any).stream?.destroyed) {
        return settle(resolve);
      }
      for (const source of sources) {
        if ((source as any).destroyed) {
          return closedEarly();
        }
        let ended = false;
        source.on("error", fail);
        source.on("end", () => (ended = true));
        source.on("close", () => ended || closedEarly());
      }
      output.on("error", (err: any) => (err?.code === "ERR_STREAM_PREMATURE_CLOSE" ? settle(resolve) : fail(err)));
      output.on("finish", () => settle(resolve));
      // Closed before it finished: the client went away
      output.on("close", () => settle(resolve));
      sources.reduce((current, next) => (current as any).pipe(next));
      (sources[sources.length - 1] as any).pipe(output, { end: true });
    });
  }

  abstract getOutputStream(): Promise<Writable>;
}

/** Abstract context for an operation, providing access to input, parameters, output, and session */
export abstract class IOperationContext<Input = any, Parameters = any, Output = any> extends Context {
  /**
   * Get the input of the context
   */
  abstract getInput(): Promise<Input>;

  /**
   * Get the raw input of the context
   */
  abstract getRawInput(limit?: number): Promise<any>;
  /**
   * Read one specific parameter
   * @param name - the name to use
   * @returns the result
   * @param defaultValue - the default value
   * @deprecated Use getParameters
   */
  parameter(name: string, defaultValue?: any): any {
    return (this.getParameters() as Record<string, any>)[name] ?? defaultValue;
  }

  abstract clearInput(): void;
  /**
   * Get the parameters of the context
   */
  abstract getParameters(): Parameters;
  /**
   * Write the output of the context
   * @param _data
   * @returns
   */
  abstract write(_data: Output): boolean;

  abstract setSession(session: any): void;

  /**
   * Create a new session
   *
   * Logout the current user
   */
  abstract newSession(): any;
}

/**
 * Data provided by the context
 */
export interface ContextProviderInfo {
  /**
   * Stream to write to
   */
  stream?: Writable;
  /**
   * If this is http context
   */
  http?: HttpContext;
  /**
   * true if this is a global context
   */
  global?: boolean;
  /**
   * Can contain any type of information
   */
  [key: string]: any;
}
/**
 * Context provider interface
 * @category CoreFeatures
 */
export interface ContextProvider {
  /**
   * Info can contain any type of information
   * @param info
   */
  getContext(info: ContextProviderInfo): Context;
}

/**
 * Context aware interface
 *
 * An object that is aware of the context
 * It should allow to set the context only if `canUpdateContext` is true
 */
export interface IContextAware {
  /**
   * Context
   */
  context: Context;
}

/**
 * Set the context update
 */
let contextUpdate = false;

/**
 * Set the context update
 * @param value - the value to set
 */
export function setContextUpdate(value: boolean) {
  contextUpdate = value;
}

/**
 * Who can update the context
 * @returns true if the condition is met
 */
export function canUpdateContext(): boolean {
  return contextUpdate;
}

/**
 * Represent a context from the web
 * It also fit the express response object
 */
export type IWebContext = IOperationContext & {
  setParameters: (params: object) => void;
  /**
   * Get the http context
   * @returns
   */
  getHttpContext: () => HttpContext;
  /**
   * Set a cookie in the browser
   * @param name
   * @param value
   * @param params
   * @returns
   */
  cookie: (name: string, value: string, params: any) => void;
  /**
   * Get the status code for the response
   */
  statusCode: number;

  /**
   * Redirect the user to another page
   */
  redirect: (url: string) => void;
  /**
   * Send the header response to the user
   */
  writeHead: (statusCode: number, headers: any) => void;
};

/**
 * Return the gather information from the repository
 * @param obj - the target object
 * @returns the result
 */
export function isWebContext(obj: any): obj is IWebContext {
  return obj.getHttpContext !== undefined && obj.cookie !== undefined;
}
