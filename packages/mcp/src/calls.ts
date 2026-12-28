import { normalizeIp, WebdaError } from "@webda/core";
import { useLog } from "@webda/workout";
import { isIP } from "node:net";

/**
 * Who makes a call, and what is known of its connection
 */
export interface Caller {
  /**
   * User of the caller, undefined for an anonymous one
   */
  userId?: string;
  /**
   * Address of the client, undefined over stdio
   */
  address?: string;
  /**
   * Resolved once the answer is written, or its connection closed; undefined over stdio
   */
  delivered?: Promise<void>;
}

/**
 * How many calls can run at the same time
 */
export interface CallLimits {
  /**
   * For one session
   */
  session: number;
  /**
   * For one user, or for the anonymous callers of one network
   */
  caller: number;
  /**
   * For all the anonymous callers
   */
  anonymous: number;
}

/**
 * The network an anonymous client is counted under: its address, or its /64 for IPv6, in which it can change address
 * at will. The clients behind an IPv4 translator (`64:ff9b::/96`) are told apart
 * @param ip - the client address
 * @returns the network
 */
export function networkOf(ip: string): string {
  const address = normalizeIp(ip).split("%")[0];
  if (isIP(address) !== 6 || /^64:ff9b::[^:]*(?::[^:]*)?$/.test(address)) {
    return address;
  }
  const [head, tail] = address.split("::").map(part => (part ? part.split(":") : []));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/**
 * The places of the running calls. A call keeps its place until its operation is over and its answer delivered, as both
 * hold memory
 */
export class RunningCalls {
  /**
   * The places taken, by session, by caller and for the anonymous callers
   */
  private readonly taken = new Map<unknown, number>();

  /**
   * Create a new RunningCalls instance
   * @param limits - how many calls can run at the same time
   * @param abandonDelay - milliseconds after which an operation that goes on without its client loses its place
   */
  constructor(
    private readonly limits: CallLimits,
    private readonly abandonDelay: number
  ) {}

  /**
   * Number of places taken
   * @param key - a session, or "anonymous"
   * @returns the number
   */
  count(key: unknown): number {
    return this.taken.get(key) ?? 0;
  }

  /**
   * Take a place
   * @param session - what identifies the session
   * @param caller - who makes the call
   * @param operationId - the operation that starts
   * @param signal - aborted when the call is: nothing it still produces is kept
   * @returns what to call when the operation is over
   * @throws TooManyRequests when there is none left
   */
  start(session: object, caller: Caller, operationId: string, signal: AbortSignal): () => void {
    const places: [unknown, number][] = [[session, this.limits.session]];
    if (caller.userId) {
      places.push([`user:${caller.userId}`, this.limits.caller]);
    } else {
      places.push(["anonymous", this.limits.anonymous]);
      if (caller.address) places.push([`network:${networkOf(caller.address)}`, this.limits.caller]);
    }
    if (places.some(([key, max]) => this.count(key) >= max)) {
      throw new WebdaError.TooManyRequests("Too many running calls, try again once one of them is over");
    }
    for (const [key] of places) this.taken.set(key, this.count(key) + 1);
    /**
     * Give the place back, once
     */
    const release = () => {
      for (const [key] of places.splice(0)) {
        const left = this.count(key) - 1;
        if (left > 0) this.taken.set(key, left);
        else this.taken.delete(key);
      }
    };
    let timer: NodeJS.Timeout | undefined;
    /**
     * Nobody waits for the operation anymore
     */
    const abandon = () => {
      timer = setTimeout(() => {
        useLog("WARN", `MCP call of ${operationId} was stopped but the operation may still run: it ignores its signal`);
        release();
      }, this.abandonDelay);
      timer.unref();
    };
    signal.addEventListener("abort", abandon, { once: true });
    return () => {
      signal.removeEventListener("abort", abandon);
      clearTimeout(timer);
      if (caller.delivered) void caller.delivered.then(release);
      else release();
    };
  }
}
