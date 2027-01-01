import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { State } from "@webda/utils";
import { useLog } from "@webda/workout";
import { Service } from "./service.js";
import { ServiceParameters } from "./serviceparameters.js";
import { useCore } from "../core/hooks.js";
import { useCoreEvents } from "../events/events.js";

/** Callback of a leadership change */
export type LeaderCallback = () => void | Promise<void>;

/** Options of a `whenLeader` registration */
export interface LeaderOptions {
  /**
   * Name of the lease the registration follows: lowercase letters, digits and `-`, 63 characters at most
   *
   * An instance competes for a named lease only while it has a registration on it. Without a name, the registration
   * follows the lease of the application, that every instance with the cluster service competes for.
   */
  lease?: string;
}

/**
 * Check the name of a lease: it becomes part of a Registry key or of the name of a Kubernetes object
 * @param lease - the name given to `whenLeader` or `isLeader`
 * @returns the name
 * @throws Error when the name is not made of lowercase letters, digits and `-`
 */
export function checkLeaseName<L extends string | undefined>(lease: L): L {
  if (lease !== undefined && !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(lease)) {
    throw new Error(
      `Invalid lease name '${lease}': use lowercase letters, digits and '-', starting and ending with a letter or a digit, 63 characters at most`
    );
  }
  return lease;
}

/**
 * Instances of an application electing one leader per lease among them
 */
export interface Cluster {
  /**
   * Run `fn` whenever this instance becomes the leader, and `deregisteredFn` when it stops leading
   *
   * Registering while already leader runs `fn` at once. The two callbacks of a registration never overlap: a
   * `deregisteredFn` waits for a pending `fn`.
   * @param fn - called when this instance becomes the leader
   * @param deregisteredFn - called when it loses the leadership, shuts down, or the registration is removed after `fn`
   *   ran
   * @param options - the lease to follow, the one of the application by default
   * @returns a function removing the registration
   */
  whenLeader(fn: LeaderCallback, deregisteredFn?: LeaderCallback, options?: LeaderOptions): () => void;
  /**
   * Check whether this instance leads now
   *
   * Call it before a write that only the leader may do: an instance that was suspended learns that its lease expired
   * from this answer first, before its `deregisteredFn`s run.
   * @param lease - the named lease, the one of the application by default. An instance without a `whenLeader`
   *   registration on a named lease does not compete for it and never leads it
   * @returns whether this instance is the leader
   */
  isLeader(lease?: string): boolean;
  /**
   * Get the identity of this instance
   * @returns the identity of this instance
   */
  getInstanceId(): string;
}

/** ClusterService parameters */
export class ClusterServiceParameters extends ServiceParameters {
  /**
   * Milliseconds a lease is valid without renewal
   * @default 15000
   */
  leaseDuration: number;
  /**
   * Milliseconds between two attempts to acquire or renew the lease, lower than `leaseDuration`
   * @default 5000
   */
  renewInterval: number;
  /**
   * Identity of this instance, unique per process: defaults to `<HOSTNAME or hostname()>-<pid>-<random>`
   */
  instanceId?: string;
  /**
   * Name of the lease of the application, and prefix of its named leases (`<leaseName>-<name>`)
   * @default "leader"
   */
  leaseName: string;

  /**
   * Load operation
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    // The pid and a random suffix: processes sharing a hostname (PM2 workers, host network) must not share it
    this.instanceId ??= `${process.env.HOSTNAME || hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
    if (this.renewInterval >= this.leaseDuration) {
      throw new Error(`renewInterval (${this.renewInterval}) must be lower than leaseDuration (${this.leaseDuration})`);
    }
    return this;
  }
}

/** A `whenLeader` registration */
interface Registration {
  /**
   * Callback function
   */
  fn: LeaderCallback;
  /**
   * Deregistered fn
   */
  deregisteredFn?: LeaderCallback;
  /** Not removed yet */
  active: boolean;
  /** `fn` ran without a `deregisteredFn` after it */
  ran: boolean;
  /** Last queued callback: the callbacks of a registration run one after the other */
  queue: Promise<void>;
}

/**
 * Registrations of `whenLeader`, run when the leadership changes
 */
class LeaderRegistrations {
  /**
   * Registrations
   */
  protected registrations = new Set<Registration>();
  /**
   * Callbacks of the registrations removed that have not settled yet
   */
  protected leaving = new Set<Promise<void>>();

  /**
   * Create a new LeaderRegistrations instance
   * @param isLeader - current leadership
   * @param onError - report a callback error
   */
  constructor(
    protected isLeader: () => boolean,
    protected onError: (err: unknown) => void
  ) {}

  /**
   * Add a registration, running `fn` at once when leading
   * @param fn - called on leadership
   * @param deregisteredFn - called after it, when the leadership ends
   * @returns a function removing the registration
   */
  add(fn: LeaderCallback, deregisteredFn?: LeaderCallback): () => void {
    const registration: Registration = { fn, deregisteredFn, active: true, ran: false, queue: Promise.resolve() };
    this.registrations.add(registration);
    void this.sync(registration);
    return () => {
      if (!registration.active) return;
      registration.active = false;
      this.registrations.delete(registration);
      const left = this.sync(registration);
      this.leaving.add(left);
      void left.then(() => this.leaving.delete(left));
    };
  }

  /**
   * Get the number of registrations
   * @returns the number of registrations not removed
   */
  get size(): number {
    return this.registrations.size;
  }

  /**
   * Bring every registration in line with the current leadership
   * @returns once their callbacks settled, the ones of the registrations removed meanwhile included
   */
  async syncAll(): Promise<void> {
    await Promise.all([...[...this.registrations].map(r => this.sync(r)), ...this.leaving]);
  }

  /**
   * Queue the callback a registration needs, after its pending one: the state is read when the callback runs
   * @param registration - the registration
   * @returns once the callback settled
   */
  protected sync(registration: Registration): Promise<void> {
    registration.queue = registration.queue.then(async () => {
      const wanted = registration.active && this.isLeader();
      if (wanted === registration.ran) return;
      registration.ran = wanted;
      try {
        await (wanted ? registration.fn() : registration.deregisteredFn?.());
      } catch (err) {
        this.onError(err);
      }
    });
    return registration.queue;
  }
}

/** Election of this instance on one lease */
interface Election {
  /** Name given to `whenLeader`, undefined for the lease of the application */
  name?: string;
  /** Whether this instance leads on the lease */
  leading: boolean;
  /** Whether the backend may hold the lease for this instance: it is released when the instance stops competing */
  held: boolean;
  /**
   * Compare the clocks with the lease
   * @returns whether the lease may have expired for the others
   */
  leaseExpired: () => boolean;
  /** Next attempt, set while the election loop of the lease runs */
  timer?: NodeJS.Timeout;
  /** Step down when no attempt succeeded before the deadline */
  deadlineTimer?: NodeJS.Timeout;
  /** `whenLeader` registrations of the lease */
  registrations: LeaderRegistrations;
  /** Last queued attempt or release: the calls to the backend for a lease run one after the other */
  queue: Promise<void>;
  /**
   * Call to the backend of an attempt that timed out, until it answers: no other attempt is sent before `until`,
   * when the call is given up
   */
  late?: { call: Promise<void>; until: number };
}

/**
 * Elect one leader per lease among the instances of an application
 *
 * Every instance competes for the lease of the application, named `leaseName`. A named lease
 * (`whenLeader(fn, stop, { lease: "cron" })`) is `<leaseName>-<name>` for the backend, and an instance competes for it
 * only while it has a registration on it: the instances that do not run a piece of work never lead it.
 *
 * The election loop of a lease acquires or renews it, then `renewInterval` after each attempt. Subclasses provide the
 * leases with {@link acquireOrRenew} and {@link release}.
 *
 * A leader stops leading before its lease can expire for the others:
 * - when an attempt fails (error, lease lost, or no answer within `leaseDuration - renewInterval`). The call of an
 *   attempt that did not answer in time is not abandoned: no other attempt is sent to the backend until it answers,
 *   or twice `leaseDuration` after it started, and a lease it acquired after this instance stopped competing is released
 * - when no attempt succeeded before its deadline: the start of the last successful attempt plus
 *   `(leaseDuration + renewInterval) / 2`. The lease, written after that start, outlives the deadline by at least
 *   `(leaseDuration - renewInterval) / 2`; an attempt that succeeds after its own deadline counts as failed.
 */
export abstract class ClusterService<T extends ClusterServiceParameters = ClusterServiceParameters>
  extends Service<T>
  implements Cluster
{
  /** Whether the election loops run */
  protected running = false;
  /** Elections by lease name, `""` for the lease of the application */
  protected elections = new Map<string, Election>();

  /**
   * Acquire a lease, or renew it when held
   * @param lease - the lease, as {@link getLeaseName} returns it
   * @returns whether this instance holds the lease
   * @throws when the lease cannot be read or written: this instance stops leading
   */
  protected abstract acquireOrRenew(lease: string): Promise<boolean>;

  /**
   * Release a lease when this instance holds it, so another instance takes over without waiting for its expiry
   * @param lease - the lease, as {@link getLeaseName} returns it
   */
  protected abstract release(lease: string): Promise<void>;

  /**
   * Get the name of a lease for the backend
   * @param name - the name given to `whenLeader`, none for the lease of the application
   * @returns `leaseName`, or `<leaseName>-<name>`
   */
  getLeaseName(name?: string): string {
    return name === undefined ? this.parameters.leaseName : `${this.parameters.leaseName}-${name}`;
  }

  /**
   * List the leases this instance can compete for: the one of the application, the ones its services declare with
   * `getLeaderLeases()` and the ones that have a registration
   *
   * An export of access rights reads it without starting the work that takes the leases.
   * @returns their names for the backend, as {@link getLeaseName} returns them
   */
  getLeaseNames(): string[] {
    const names = new Set<string>([...this.elections.values()].map(e => e.name).filter(n => n !== undefined));
    let services: Record<string, any> = {};
    try {
      services = useCore().getServices();
    } catch {
      // No core
    }
    for (const service of Object.values(services)) {
      for (const name of service.getLeaderLeases?.() ?? []) names.add(checkLeaseName(name));
    }
    return [this.getLeaseName(), ...[...names].sort().map(name => this.getLeaseName(name))];
  }

  /**
   * Get the election of a lease, created at its first use
   * @param name - the name given to `whenLeader`, none for the lease of the application
   * @returns the election
   */
  protected getElection(name?: string): Election {
    const key = checkLeaseName(name) ?? "";
    let election = this.elections.get(key);
    if (!election) {
      election = {
        name,
        leading: false,
        held: false,
        leaseExpired: () => true,
        registrations: new LeaderRegistrations(
          () => election!.leading,
          err => this.log("ERROR", "whenLeader callback failed", err)
        ),
        queue: Promise.resolve()
      };
      this.elections.set(key, election);
    }
    return election;
  }

  /**
   * Tell whether this instance competes for a lease
   * @param election - the election of the lease
   * @returns true while the service runs, for a named lease only with a registration on it
   */
  protected competes(election: Election): boolean {
    return this.running && (election.name === undefined || election.registrations.size > 0);
  }

  /** @override */
  whenLeader(fn: LeaderCallback, deregisteredFn?: LeaderCallback, options: LeaderOptions = {}): () => void {
    const election = this.getElection(options.lease);
    const remove = election.registrations.add(fn, deregisteredFn);
    if (election.name === undefined) return remove;
    void this.update(election);
    return () => {
      remove();
      // The last registration of a named lease is gone: stop competing and release it
      void this.update(election);
    };
  }

  /** @override */
  isLeader(lease?: string): boolean {
    const election = this.elections.get(checkLeaseName(lease) ?? "");
    return !!election && !election.leaseExpired() && election.leading;
  }

  /** @override */
  getInstanceId(): string {
    return this.parameters.instanceId!;
  }

  /**
   * Adopt the free `whenLeader` registrations made before this service was created
   * @returns this
   */
  resolve(): this {
    super.resolve();
    try {
      const services = useCore()?.getServices();
      if (services && Object.values(services).includes(this)) attachPending(services);
    } catch {
      // No core
    }
    return this;
  }

  /**
   * Start the election loops: the lease of the application, and the named leases that have a registration
   * @returns once the first attempt on each is done
   */
  async init(): Promise<this> {
    await super.init();
    this.running = true;
    this.getElection();
    await Promise.all([...this.elections.values()].map(election => this.update(election)));
    return this;
  }

  /**
   * A pending attempt, then the `deregisteredFn`s, have `leaseDuration - renewInterval` each, and an attempt that
   * timed out `renewInterval`
   * @override
   */
  getStopTimeout(): number {
    return 2 * this.parameters.leaseDuration - this.parameters.renewInterval;
  }

  /**
   * Stop the election loops, call the `deregisteredFn`s and release the leases held
   *
   * A lease is released once the `deregisteredFn`s of its registrations settled, see {@link update}. An attempt that
   * timed out and has not answered yet is awaited for `renewInterval` at most, to release what it acquired.
   */
  async stop(): Promise<void> {
    this.running = false;
    const elections = [...this.elections.values()];
    await Promise.all(elections.map(election => this.update(election)));
    await Promise.all(elections.map(election => election.registrations.syncAll()));
    const late = elections.map(election => election.late?.call).filter(call => call !== undefined);
    if (late.length) {
      await this.settledWithin(Promise.all(late), this.parameters.renewInterval);
    }
    await super.stop();
  }

  /**
   * Bring the election of a lease in line with {@link competes}: start its loop, or stop it and release the lease
   *
   * An instance that stops competing stops leading at once. The release waits for a pending attempt, then for the
   * `deregisteredFn`s of the lease: the next leader does not start while the work of this one stops. They are awaited
   * for `leaseDuration - renewInterval` at most, the time after which the lease can expire on its own.
   * @param election - the election of the lease
   * @returns once the first attempt, or the release, is done
   */
  protected update(election: Election): Promise<void> {
    let stopped: Promise<void> | undefined;
    if (!this.competes(election)) {
      clearTimeout(election.timer);
      election.timer = undefined;
      clearTimeout(election.deadlineTimer);
      election.deadlineTimer = undefined;
      stopped = this.setLeading(election, false);
    }
    election.queue = election.queue.then(async () => {
      if (!this.competes(election)) {
        const timeout = this.parameters.leaseDuration - this.parameters.renewInterval;
        if (election.held && !(await this.settledWithin(stopped ?? election.registrations.syncAll(), timeout))) {
          this.log(
            "WARN",
            `The callbacks of the cluster lease ${this.getLeaseName(election.name)} still run after ${timeout}ms: ` +
              "the lease is released, the next leader can start before they end"
          );
        }
        await this.releaseHeld(election);
      } else if (!election.timer) {
        await this.attempt(election);
      }
    });
    return election.queue;
  }

  /**
   * Wait for a promise, for a time at most
   * @param promise - what to wait for, it does not reject
   * @param timeoutMs - the time to wait at most
   * @returns whether the promise settled in time
   */
  protected settledWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    let timeout: NodeJS.Timeout;
    return Promise.race([
      promise.then(() => true),
      new Promise<boolean>(resolve => {
        timeout = setTimeout(() => resolve(false), timeoutMs);
        timeout.unref?.();
      })
    ]).finally(() => clearTimeout(timeout));
  }

  /**
   * Release a lease that the backend may hold for this instance
   * @param election - the election of the lease
   */
  protected async releaseHeld(election: Election): Promise<void> {
    if (!election.held) return;
    election.held = false;
    try {
      await this.release(this.getLeaseName(election.name));
    } catch (err) {
      this.log("ERROR", `Cannot release the cluster lease ${this.getLeaseName(election.name)}`, err);
    }
  }

  /**
   * Acquire or renew a lease once, then schedule the next attempt
   *
   * The callbacks are not awaited: a long `fn` never delays the renewals.
   * @param election - the election of the lease, the one of the application by default
   */
  protected async attempt(election: Election = this.getElection()): Promise<void> {
    if (!this.competes(election)) return;
    const lease = this.getLeaseName(election.name);
    const start = performance.now();
    const deadline = start + this.getLeadingWindow();
    const wallDeadline = Date.now() + this.getLeadingWindow();
    // The first of both: the clock of the system can be moved back, the other one may not count a suspension
    const expired = () => performance.now() >= deadline || Date.now() >= wallDeadline;
    let leading = false;
    if (election.late && start < election.late.until) {
      // Two writes for one lease would race: the one that comes back last would decide what this instance holds
      this.log("WARN", `The former attempt on the cluster lease ${lease} has not answered yet: no other one is sent`);
    } else {
      let answered = false;
      let call: Promise<boolean> | undefined;
      try {
        call = this.acquireOrRenew(lease).finally(() => (answered = true));
        leading = await this.withTimeout(call);
        election.held = leading;
      } catch (err) {
        // The write may have reached the backend: release it when this instance stops competing
        election.held = true;
        this.log("ERROR", `Cannot acquire or renew the cluster lease ${lease}`, err);
        if (call && !answered) this.followLateAttempt(election, call, start + 2 * this.parameters.leaseDuration);
      }
    }
    if (!this.competes(election)) {
      // Stopped during the attempt: the release queued by what stopped it runs next, once the callbacks settled
      return;
    }
    if (leading && expired()) {
      this.log("WARN", `Cluster lease ${lease} acquired or renewed too late, not leading on it`);
      leading = false;
    }
    clearTimeout(election.deadlineTimer);
    election.deadlineTimer = undefined;
    if (leading) {
      election.leaseExpired = expired;
      election.deadlineTimer = setTimeout(() => {
        this.log("WARN", `Cluster lease ${lease} not renewed in time, stop leading`);
        void this.setLeading(election, false);
      }, deadline - performance.now());
      election.deadlineTimer.unref?.();
    }
    void this.setLeading(election, leading);
    clearTimeout(election.timer);
    election.timer = setTimeout(() => {
      election.queue = election.queue.then(() => this.attempt(election));
    }, this.parameters.renewInterval);
    election.timer.unref?.();
  }

  /**
   * Follow the call to the backend of an attempt that timed out: until it answers no other attempt is sent, and what
   * it acquired once this instance stopped competing is released
   * @param election - the election of the lease
   * @param call - the call that has not answered
   * @param until - time of `performance.now()` after which another attempt is sent anyway
   */
  protected followLateAttempt(election: Election, call: Promise<boolean>, until: number): void {
    const late = { call: undefined as unknown as Promise<void>, until };
    election.late = late;
    late.call = call
      .catch(() => undefined)
      .then(() => {
        if (election.late === late) election.late = undefined;
        election.queue = election.queue.then(async () => {
          if (this.competes(election)) return;
          // Whatever it answered, the lease may be written: the release of the stop could not see it
          election.held = true;
          await this.releaseHeld(election);
        });
        return election.queue;
      });
  }

  /**
   * Get milliseconds after the start of a successful attempt during which this instance leads:
   * @returns milliseconds after the start of a successful attempt during which this instance leads:
   *   `(leaseDuration + renewInterval) / 2`, between the next attempt and the expiry of the lease
   */
  protected getLeadingWindow(): number {
    return (this.parameters.leaseDuration + this.parameters.renewInterval) / 2;
  }

  /**
   * Fail an attempt that does not answer within `leaseDuration - renewInterval`
   * @param attempt - the attempt
   * @returns its result
   */
  protected withTimeout<R>(attempt: Promise<R>): Promise<R> {
    let timeout: NodeJS.Timeout;
    const timeoutMs = this.parameters.leaseDuration - this.parameters.renewInterval;
    return Promise.race([
      attempt,
      new Promise<R>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Cluster lease attempt timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
        timeout.unref?.();
      })
    ]).finally(() => clearTimeout(timeout));
  }

  /**
   * Change the leadership on a lease, running the callbacks of its registrations
   * @param election - the election of the lease
   * @param leading - whether this instance leads
   * @returns once the callbacks settled
   */
  protected async setLeading(election: Election, leading: boolean): Promise<void> {
    if (leading !== election.leading) {
      election.leading = leading;
      this.log(
        "INFO",
        `${leading ? "Leading" : "Stopped leading"} the cluster lease ${this.getLeaseName(election.name)}`,
        this.getInstanceId()
      );
    }
    await election.registrations.syncAll();
  }
}

/**
 * Cluster of a single instance, always leader of every lease
 */
class LocalCluster implements Cluster {
  /**
   * Registrations
   */
  protected registrations = new LeaderRegistrations(
    () => true,
    err => useLog("ERROR", "whenLeader callback failed", err)
  );

  /** @override */
  whenLeader(fn: LeaderCallback, deregisteredFn?: LeaderCallback, options: LeaderOptions = {}): () => void {
    checkLeaseName(options.lease);
    return this.registrations.add(fn, deregisteredFn);
  }

  /** @override */
  isLeader(lease?: string): boolean {
    checkLeaseName(lease);
    return true;
  }

  /** @override */
  getInstanceId(): string {
    return "local";
  }
}

/** Cluster used when the application has no ClusterService */
const localCluster = new LocalCluster();

/** A free `whenLeader` registration waiting for the services of its Core to be created */
interface PendingRegistration {
  /**
   * Callback function
   */
  fn: LeaderCallback;
  /**
   * Deregistered fn
   */
  deregisteredFn?: LeaderCallback;
  /** Lease to follow */
  options?: LeaderOptions;
  /** Removal of the registration once attached */
  unregister?: () => void;
  /** Removed before being attached */
  removed: boolean;
}

/** Pending registrations, by services map of their Core */
const pendingRegistrations = new WeakMap<object, PendingRegistration[]>();
/** Whether the listener attaching the pending registrations is set */
let pendingListener = false;

/**
 * Attach the pending registrations of a Core to its cluster
 * @param services - the services of the Core
 */
function attachPending(services: object) {
  const pending = pendingRegistrations.get(services);
  if (!pending) return;
  pendingRegistrations.delete(services);
  const cluster: Cluster =
    (Object.values(services).find(s => s instanceof ClusterService) as Cluster | undefined) ?? localCluster;
  for (const registration of pending.filter(r => !r.removed)) {
    registration.unregister = cluster.whenLeader(registration.fn, registration.deregisteredFn, registration.options);
  }
}

/**
 * Return the services of the current Core until it emits `Webda.Init.Services`, undefined otherwise: services are
 * @returns the services of the current Core until it emits `Webda.Init.Services`, undefined otherwise: services are
 *   created during `Core.init()`, so the cluster service may not exist yet
 */
function servicesBeingCreated(): Record<string, unknown> | undefined {
  try {
    const core = useCore();
    if (core && ["initial", "loading", "resolving", "resolved", "initializing"].includes(State.getCurrentState(core))) {
      return core.getServices();
    }
  } catch {
    // No core
  }
  return undefined;
}

/**
 * Get the cluster of the application
 * @returns the first ClusterService of the application, or a single-instance cluster always leader
 */
export function useCluster(): Cluster {
  let services: Record<string, unknown> = {};
  try {
    services = useCore()?.getServices() ?? {};
  } catch {
    // No core: single instance
  }
  return (Object.values(services).find(s => s instanceof ClusterService) as Cluster) ?? localCluster;
}

/**
 * Run `fn` whenever this instance becomes the leader of the cluster, or of a named lease, and `deregisteredFn` when it
 * stops leading
 *
 * Called while the Core initializes, before a cluster service exists (from a constructor, `resolve()` or `init()` of
 * a service configured before it), the registration waits for that cluster service to be resolved, or for the end of
 * the initialization to fall back to the local cluster.
 * @param fn - called when this instance becomes the leader
 * @param deregisteredFn - called when it loses the leadership or shuts down
 * @param options - the lease to follow, the one of the application by default
 * @returns a function removing the registration
 * @throws Error when the name of the lease is invalid
 * @see Cluster.whenLeader
 */
export function whenLeader(fn: LeaderCallback, deregisteredFn?: LeaderCallback, options?: LeaderOptions): () => void {
  checkLeaseName(options?.lease);
  const cluster = useCluster();
  const services = cluster === localCluster ? servicesBeingCreated() : undefined;
  if (!services) {
    return cluster.whenLeader(fn, deregisteredFn, options);
  }
  // The cluster service may come later in the configuration: wait for every service to be created
  const registration: PendingRegistration = { fn, deregisteredFn, options, removed: false };
  if (!pendingRegistrations.has(services)) pendingRegistrations.set(services, []);
  pendingRegistrations.get(services)!.push(registration);
  if (!pendingListener) {
    pendingListener = true;
    useCoreEvents("Webda.Init.Services", attachPending);
  }
  return () => {
    registration.removed = true;
    registration.unregister?.();
  };
}
