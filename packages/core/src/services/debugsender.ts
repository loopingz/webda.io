import { FatalInitError } from "../errors/errors.js";
import { ServiceParameters } from "./serviceparameters.js";

/**
 * Messages a debug sender keeps: the oldest are dropped
 */
export const DEBUG_SENDER_KEPT = 100;

/**
 * Parameters of the senders that send nothing (`DebugMailer`, `DebugSmsSender`)
 */
export class DebugSenderParameters extends ServiceParameters {
  /**
   * Start with `NODE_ENV=production`: the messages, with the codes and the links they carry, are then only logged and
   * kept in memory, nobody receives them
   *
   * @default false
   */
  allowProduction?: boolean;
}

/**
 * Refuse to start a debug sender in production: the codes and links it is given would reach the logs, and nobody
 * @param name - name of the service
 * @param parameters - its parameters
 * @throws FatalInitError with `NODE_ENV=production`, unless `allowProduction` is set
 */
export function checkDebugSender(name: string, parameters: DebugSenderParameters | undefined): void {
  if (process.env.NODE_ENV === "production" && !parameters?.allowProduction) {
    throw new FatalInitError(
      `${name} sends nothing, it only logs and keeps the messages: configure a real sender in production, ` +
        `or set its parameter allowProduction`
    );
  }
}

/**
 * Keep a message of a debug sender, and only the last {@link DEBUG_SENDER_KEPT}
 * @param sent - the messages kept
 * @param message - the message
 */
export function keepDebugMessage<T>(sent: T[], message: T): void {
  sent.push(message);
  if (sent.length > DEBUG_SENDER_KEPT) {
    sent.splice(0, sent.length - DEBUG_SENDER_KEPT);
  }
}
