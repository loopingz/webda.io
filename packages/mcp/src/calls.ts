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
 * What a call counts for, and its limit
 */
type Place = [key: unknown, max: number];

/**
 * Milliseconds between two warnings about the refused anonymous callers
 */
const REFUSED_WARNING_DELAY = 60_000;

/**
 * The networks an anonymous client is counted under: its address, or for IPv6 its /64, in which it can change address at
 * will, then its /48, the largest block a site usually gets. The clients behind an IPv4 translator (`64:ff9b::/96`) are
 * told apart
 * @param ip - the client address
 * @returns the networks, the smallest first
 */
export function networksOf(ip: string): string[] {
  const address = normalizeIp(ip).split("%")[0];
  if (isIP(address) !== 6 || /^64:ff9b::[^:]*(?::[^:]*)?$/.test(address)) {
    return [address];
  }
  const [head, tail] = address.split("::").map(part => (part ? part.split(":") : []));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  return [4, 3].map(length => `${groups.slice(0, length).join(":")}::/${16 * length}`);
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
   * When the last warning about the refused anonymous callers was logged
   */
  private warnedAt = -Infinity;

  /**
   * Create a new RunningCalls instance
   * @param limits - how many calls can run at the same time
   * @param abandonDelay - milliseconds after which an operation that goes on without its client only counts for its caller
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
    const shared: Place[] = [[session, this.limits.session]];
    const own: Place[] = [];
    if (caller.userId) {
      own.push([`user:${caller.userId}`, this.limits.caller]);
    } else {
      shared.push(["anonymous", this.limits.anonymous]);
      if (caller.address) {
        // A site has twice the places of one of its networks
        own.push(
          ...networksOf(caller.address).map((network, i): Place => [`network:${network}`, (i + 1) * this.limits.caller])
        );
      }
    }
    const isFull = ([key, max]: Place) => this.count(key) >= max;
    if ([...shared, ...own].some(isFull)) {
      const full = own.find(isFull);
      if (full && !caller.userId) this.warnRefused(full);
      throw new WebdaError.TooManyRequests("Too many running calls, try again once one of them is over");
    }
    for (const [key] of [...shared, ...own]) this.taken.set(key, this.count(key) + 1);
    /**
     * Give places back, once
     * @param places - the places
     */
    const release = (places: Place[]) => {
      for (const [key] of places.splice(0)) {
        const left = this.count(key) - 1;
        if (left > 0) this.taken.set(key, left);
        else this.taken.delete(key);
      }
    };
    let timer: NodeJS.Timeout | undefined;
    /**
     * Nobody waits for the operation anymore. The other callers do not wait for its end, its own caller does: it cannot
     * start more and more of them
     */
    const abandon = () => {
      timer = setTimeout(() => {
        useLog("WARN", `MCP call of ${operationId} was stopped, but its operation still runs`);
        release(shared);
      }, this.abandonDelay);
      timer.unref();
    };
    if (signal.aborted) abandon();
    else signal.addEventListener("abort", abandon, { once: true });
    /**
     * Give all the places back
     */
    const end = () => {
      release(shared);
      release(own);
    };
    return () => {
      signal.removeEventListener("abort", abandon);
      clearTimeout(timer);
      if (caller.delivered) void caller.delivered.then(end);
      else end();
    };
  }

  /**
   * Warn that the anonymous callers of a network are refused, once a minute at most
   * @param place - the network and its limit
   */
  private warnRefused(place: Place): void {
    const [network, max] = place;
    const now = performance.now();
    if (now - this.warnedAt < REFUSED_WARNING_DELAY) return;
    this.warnedAt = now;
    useLog(
      "WARN",
      `MCP calls are refused: the anonymous callers already run ${max} (${network}). If this address is a reverse proxy or a load balancer, add it to the trustedProxies parameter of the HttpServer and make it send X-Forwarded-For; otherwise see maxCallerCalls`
    );
  }
}
