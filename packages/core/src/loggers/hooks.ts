import { WorkerOutput, useLog, useLogLevel, useOutput } from "@webda/workout";
import { Logger } from "./ilogger.js";
import type { AbstractService } from "../core/icore.js";
import { Model } from "@webda/models";
import { useModelId } from "../application/hooks.js";

/**
 * Default output
 */
let output: { log: (level: any, ...args: any[]) => void } = console;
let workerOutput: WorkerOutput;

export { useLog, useLogLevel, useOutput };

/**
 * Set the global log output target for all loggers
 * @param object - the target object
 * @param object.log - the object.log
 */
export function setLogContext(object: { log: (level: any, ...args: any[]) => void }) {
  output = object;
  if (output instanceof WorkerOutput) {
    workerOutput = output;
  }
}

/**
 * Return a logger for the given class
 * @param clazz - the class to check
 * @returns the result
 */
export function useLogger(clazz: string | AbstractService | Model): Logger {
  let className = typeof clazz === "string" ? clazz : "";
  if (typeof clazz !== "string") {
    if (clazz instanceof Model) {
      className = useModelId(clazz)!;
    } else {
      className = clazz.getName();
    }
    className ||= "Unknown";
  }
  return new Logger(workerOutput, { class: className });
}
