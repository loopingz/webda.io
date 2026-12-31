import { AbstractService } from "../services/iservice.js";
import { Context, ContextProviderInfo } from "../contexts/icontext.js";
import { IWebContext } from "../contexts/icontext.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { EventEmitter } from "node:events";
import { useLog } from "@webda/workout";
import type { OperationSubject } from "../core/operations.js";

/**
 * Core events type definition
 */
export type CoreEvents = {
  /**
   * Emitted when new result is sent
   */
  "Webda.Result": { context: IWebContext };
  /**
   * Emitted when new request comes in
   */
  "Webda.Request": { context: IWebContext };
  /**
   * Emitted when a request does not match any route
   */
  "Webda.404": { context: IWebContext };
  /**
   * Emitted when Services have been initialized
   */
  "Webda.Init.Services": { [key: string]: AbstractService };
  /**
   * Emitted when Services have been created
   */
  "Webda.Create.Services": { [key: string]: AbstractService };
  /**
   * Emitted when Core is initialized
   */
  "Webda.Init": Record<string, any>;
  /**
   * Emitted whenever a new Context is created
   */
  "Webda.NewContext": {
    context: Context;
    info: ContextProviderInfo;
  };
  /**
   * Sent when route is added to context
   */
  "Webda.UpdateContextRoute": {
    context: IWebContext;
    /**
     * Template of the matched route, without its query part (`/tasks/{uuid}`)
     */
    route?: string;
  };
  /**
   * An operation ended without error, its transaction committed. `callOperation` waits for the listeners, never longer
   * than one second: what they throw is logged and changes nothing for the caller
   */
  "Webda.OperationSuccess": {
    context: OperationContext;
    operationId: string;
    /** How long the call took, in milliseconds, from its checks to its result */
    duration: number;
    /** The arguments the method was called with, their secrets masked */
    arguments?: unknown[];
    /** Object the operation targeted, when it has one */
    subject?: OperationSubject;
    /** Whether the call ran in dry mode */
    dryRun?: boolean;
  };
  /**
   * An operation failed or was refused, its transaction rolled back. `callOperation` waits for the listeners as it
   * does for `Webda.OperationSuccess`
   */
  "Webda.OperationFailure": {
    context: OperationContext;
    operationId: string;
    error: Error;
    /** How long the call took, in milliseconds, until it failed */
    duration: number;
    /** The arguments the method was called with, their secrets masked: none when the call failed before them */
    arguments?: unknown[];
    /** Object the operation targeted, when it has one */
    subject?: OperationSubject;
    /** Whether the call ran in dry mode */
    dryRun?: boolean;
  };
  /**
   * A call was refused before the operation ran: `permission`, MFA, an authorizer, or the static `canAct` asked before
   * the input. Not sent for a listing, nor for an input that is not valid. `callOperation` sends
   * `Webda.OperationFailure` after it. The refusal is answered once the listeners are done, or after one second
   */
  "Webda.OperationRefused": {
    context: OperationContext;
    operationId: string;
    /** Why, when the refusal is an error */
    error?: Error;
  };
  "Webda.OperationDisabled": {
    context: OperationContext;
    operationId: string;
    flag: string;
  };
  /**
   * An operation is about to run: the caller is authorized, the input is not read yet. `callOperation` waits for every
   * listener, and a listener that throws refuses the call with its error
   */
  "Webda.BeforeOperation": {
    context: OperationContext;
    operationId: string;
    /** Whether the call runs in dry mode */
    dryRun?: boolean;
  };
  "Webda.OperationDryRun": {
    context: OperationContext;
    operationId: string;
    arguments: unknown[];
    /** Object the operation targeted, when it has one */
    subject?: OperationSubject;
  };
  "Webda.Configuration.Applying": { configuration: { [key: string]: any }; delta: { [key: string]: any } };
  "Webda.Configuration.Applied": {
    configuration: { [key: string]: any };
    delta: { [key: string]: any };
    /** The services that refused the change and keep their former parameters */
    refused: string[];
  };
};

/** Base event class that carries a request context */
export class EventWithContext<T extends Context = Context> {
  /**
   * Context
   */
  context: T;
}

const emitter = new EventEmitter();
/**
 * Emit a core event.
 *
 * Async listeners can return a rejected promise that would otherwise escape as
 * an unhandled rejection and crash the process. We iterate listeners manually
 * so we can attach a `.catch()` on async returns and isolate sync throws —
 * listeners must never take down the emitter's caller.
 *
 * @param event - the event name
 * @param data - the data to process
 */
export function emitCoreEvent<K extends keyof CoreEvents>(event: K, data: CoreEvents[K]) {
  runListeners(event, data);
}

/**
 * Emit a core event and wait for its async listeners, never longer than the timeout: one that is late goes on alone
 * @param event - the event name
 * @param data - the data to process
 * @param timeout - the longest wait, in milliseconds
 */
export async function waitCoreEvent<K extends keyof CoreEvents>(
  event: K,
  data: CoreEvents[K],
  timeout: number = 1000
): Promise<void> {
  const pending = runListeners(event, data);
  if (pending.length === 0) return;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      useLog("WARN", `Listeners of "${String(event)}" still running after ${timeout}ms: not waited for`);
      resolve();
    }, timeout);
  });
  await Promise.race([Promise.all(pending), late]);
  clearTimeout(timer);
}

/**
 * Emit a core event and wait for every listener, whatever the time they take: the first error of a listener is thrown,
 * once all of them are done
 * @param event - the event name
 * @param data - the data to process
 * @throws what a listener threw
 */
export async function askCoreEvent<K extends keyof CoreEvents>(event: K, data: CoreEvents[K]): Promise<void> {
  const results = await Promise.allSettled(
    // The raw listeners: the wrapper of a `once` listener removes it when it is called
    emitter.rawListeners(event).map(async listener => (listener as (d: CoreEvents[K]) => unknown)(data))
  );
  const refused = results.find(result => result.status === "rejected");
  if (refused) {
    throw refused.reason;
  }
}

/**
 * Run the listeners of a core event, logging their errors
 * @param event - the event name
 * @param data - the data to process
 * @returns the async listeners still running: they never reject
 */
function runListeners<K extends keyof CoreEvents>(event: K, data: CoreEvents[K]): Promise<unknown>[] {
  const pending: Promise<unknown>[] = [];
  // The raw listeners: the wrapper of a `once` listener removes it when it is called
  for (const listener of emitter.rawListeners(event)) {
    try {
      const result = (listener as (d: CoreEvents[K]) => unknown)(data);
      if (result && typeof (result as Promise<unknown>).then === "function") {
        pending.push(
          (result as Promise<unknown>).catch(err => {
            useLog("ERROR", `Async listener error on "${String(event)}":`, err);
          })
        );
      }
    } catch (err) {
      useLog("ERROR", `Listener error on "${String(event)}":`, err);
    }
  }
  return pending;
}

/**
 * Add a listener to a core event
 * @param event - the event name
 * @param listener - the event listener
 * @param once - whether to listen once
 * @returns true if the condition is met
 */
export function useCoreEvents<K extends keyof CoreEvents>(
  event: K,
  listener: (evt: CoreEvents[K]) => Promise<void> | void,
  once: boolean = false
): () => void {
  emitter[once ? "once" : "on"](event, listener);
  return () => emitter.off(event, listener);
}
