import { useLog } from "@webda/workout";

/**
 * Name the client at an address: the address itself, or the /48 of an IPv6 one, as a single client is given a whole
 * network and can use a new address for each connection
 * @param ip - the address as `normalizeIp` returns it, undefined when unknown
 * @returns the name of the client
 */
export function addressClient(ip: string | undefined): string {
  if (!ip?.includes(":")) return `address:${ip ?? "unknown"}`;
  const [start, end] = ip.split("%")[0].split("::");
  const groups = start.split(":").map(group => group || "0");
  if (end !== undefined) {
    const last = end ? end.split(":") : [];
    groups.push(...Array(8 - groups.length - last.length).fill("0"), ...last);
  }
  return `address:${groups.slice(0, 3).join(":")}::/48`;
}

/** What limits a kind of places */
type ShareLimits = {
  /** The most places of one client, 0 for no limit */
  perClient: () => number;
  /** Places of all the clients above which the ones that hold the most are refused */
  total?: () => number;
  /** Places of all the clients above which every client is refused */
  ceiling?: () => number;
};

/**
 * Places shared between clients, each of which can only use up its own share
 */
export class Shares {
  /** Places by client: a client without any has no entry */
  readonly held = new Map<string, number>();
  /** Places of all the clients */
  total = 0;

  /**
   * Create the places
   * @param limits - read each time they are needed
   */
  constructor(private readonly limits: ShareLimits) {}

  /**
   * Tell whether a client may not take one more place
   * @param client - the client
   * @returns true when it has all it can hold or, once the total is reached, an equal part of it
   */
  refuses(client: string): boolean {
    const held = this.held.get(client) ?? 0;
    const perClient = this.limits.perClient();
    if (perClient > 0 && held >= perClient) return true;
    const total = this.limits.total?.() ?? Infinity;
    if (this.total < total) return false;
    if (this.total >= (this.limits.ceiling?.() ?? Infinity)) return true;
    const clients = this.held.size + (held ? 0 : 1);
    return held >= Math.max(1, Math.floor(total / clients));
  }

  /**
   * Take a place
   * @param client - who takes it
   */
  add(client: string): void {
    this.total++;
    this.held.set(client, (this.held.get(client) ?? 0) + 1);
  }

  /**
   * Give places back
   * @param client - who held them
   * @param count - how many
   */
  remove(client: string, count: number = 1): void {
    this.total -= count;
    const left = this.held.get(client)! - count;
    if (left) this.held.set(client, left);
    else this.held.delete(client);
  }
}

/** The parameters of the service that limit its clients */
export type ClientLimits = {
  maxConcurrentCalls: number;
  maxCallsPerClient: number;
  maxStreamsPerClient: number;
  maxAbandonedRuns: number;
  maxAbandonedRunsPerClient: number;
  abandonedRunTimeout: number;
};

/** The place of a call */
export interface CallPlace {
  /**
   * Give the call to its client, once it is known
   * @param client - the authenticated user, or the client at the address
   * @param streaming - whether the call streams messages
   * @returns why the call is refused, undefined when it is not
   */
  admit(client: string, streaming: boolean): string | undefined;
  /** The call is over: its place is free, its operation may go on */
  leave(): void;
  /** The operation is over */
  end(): void;
}

/**
 * Counts the calls of each client, and the runs they leave behind
 */
export class GrpcClients {
  /** Calls whose user is not known yet, by address: they take nothing from the users behind the same address */
  readonly arrivals: Shares;
  /** Calls in progress */
  readonly calls: Shares;
  /** Streaming calls among them */
  readonly streams: Shares;
  /** Runs that go on after the end of their call */
  readonly abandoned: Shares;

  /**
   * Create the counts
   * @param limits - the parameters, read each time they are needed
   */
  constructor(private readonly limits: () => ClientLimits) {
    const calls = {
      perClient: () => limits().maxCallsPerClient,
      total: () => limits().maxConcurrentCalls,
      // The clients that hold little are served above the total, within what the memory can take
      ceiling: () => 2 * limits().maxConcurrentCalls
    };
    this.arrivals = new Shares(calls);
    this.calls = new Shares(calls);
    this.streams = new Shares({ perClient: () => limits().maxStreamsPerClient });
    this.abandoned = new Shares({
      perClient: () => limits().maxAbandonedRunsPerClient,
      total: () => limits().maxAbandonedRuns
    });
  }

  /**
   * Take a place for a call that arrives
   * @param address - the client at its address
   * @param operation - the operation it calls
   * @returns its place, undefined when it is refused
   */
  arrive(address: string, operation: string): CallPlace | undefined {
    if (this.arrivals.refuses(address)) return undefined;
    let client = address;
    let places = [this.arrivals];
    let over = false;
    let timer: NodeJS.Timeout | undefined;
    this.arrivals.add(client);
    const free = () => places.splice(0).forEach(shares => shares.remove(client));
    const place: CallPlace = {
      admit: (owner, streaming) => {
        free();
        client = owner;
        if (this.calls.refuses(client)) return "Too many calls in progress";
        if (streaming && this.streams.refuses(client)) return "Too many streams in progress";
        if (this.abandoned.refuses(client)) return "Too many cancelled calls still running";
        places = streaming ? [this.calls, this.streams] : [this.calls];
        places.forEach(shares => shares.add(client));
        return undefined;
      },
      leave: () => {
        if (over) return;
        over = true;
        // Above its share of abandoned runs, the client keeps the place of the call until the run ends
        if (!this.abandoned.refuses(client)) {
          free();
          places = [this.abandoned];
          this.abandoned.add(client);
        }
        const { abandonedRunTimeout } = this.limits();
        timer = setTimeout(
          () => {
            free();
            useLog(
              "WARN",
              `[gRPC ${operation}] still running ${abandonedRunTimeout} ms after the end of its call: it does not ` +
                "stop when its context is cancelled, and is no longer counted"
            );
          },
          Math.min(abandonedRunTimeout, 2 ** 31 - 1)
        ).unref();
      },
      end: () => {
        over = true;
        clearTimeout(timer);
        free();
      }
    };
    return place;
  }
}
