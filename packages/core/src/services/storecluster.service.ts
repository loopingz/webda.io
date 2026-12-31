import { ClusterService, ClusterServiceParameters } from "./cluster.service.js";
import { useRegistry } from "../models/registry.model.js";
import { UpdateConditionFailError } from "../stores/store.js";

/** StoreClusterService parameters */
export class StoreClusterServiceParameters extends ClusterServiceParameters {}

/** Lease fields of the Registry entry */
interface LeaseEntry {
  /**
   * Owner
   */
  owner?: string;
  /**
   * Lease until
   */
  leaseUntil?: number;
}

/**
 * Leader election on Registry entries: `cluster:<leaseName>`, and `cluster:<leaseName>-<name>` per named lease
 *
 * A lease is `{ owner, leaseUntil }`, written with a conditional patch on `leaseUntil`: two instances never both
 * win. It works on every store backing the Registry.
 *
 * `leaseUntil` is a time of the clock of its owner, that the other instances compare with their own: the clocks of
 * the instances must agree within `(leaseDuration - renewInterval) / 2`, the time a lease outlives the leadership of
 * its owner. An instance whose clock is further ahead takes a lease that its owner still leads on.
 *
 * @WebdaModda
 */
export class StoreClusterService<
  T extends StoreClusterServiceParameters = StoreClusterServiceParameters
> extends ClusterService<T> {
  /** `leaseUntil` last written by this instance, by lease */
  protected leaseUntil = new Map<string, number>();

  /**
   * Return the Registry entry id of a lease
   * @param lease - the lease
   * @returns the Registry entry id of the lease
   */
  protected leaseId(lease: string): string {
    return `cluster:${lease}`;
  }

  /** @override */
  protected async acquireOrRenew(lease: string): Promise<boolean> {
    const registry: any = useRegistry();
    const id = this.leaseId(lease);
    const owner = this.getInstanceId();
    if (!(await registry.exists(id))) {
      try {
        await registry.create({ uuid: id, leaseUntil: 0 });
      } catch {
        // Another instance created it first: the conditional patch below decides
      }
    }
    const entry: LeaseEntry = await registry.get(id);
    const previous = Number(entry.leaseUntil ?? 0);
    const now = Date.now();
    if (entry.owner !== owner && previous > now) {
      return false;
    }
    // Always a new value: an instance that read the same lease fails the condition
    const leaseUntil = Math.max(now + this.parameters.leaseDuration, previous + 1);
    try {
      await registry.patch(id, { owner, leaseUntil }, "leaseUntil", entry.leaseUntil);
    } catch (err) {
      if (err instanceof UpdateConditionFailError || (await this.leaseChanged(lease, entry))) return false;
      throw err;
    }
    this.leaseUntil.set(lease, leaseUntil);
    return true;
  }

  /**
   * After a failed conditional patch, tell a lost race from any other Registry failure
   *
   * Stores do not all raise {@link UpdateConditionFailError} on a failed condition.
   * @param lease - the lease
   * @param entry - the lease the patch expected
   * @returns whether the lease changed since it was read
   */
  protected async leaseChanged(lease: string, entry: LeaseEntry): Promise<boolean> {
    try {
      const latest: LeaseEntry = await useRegistry().get(this.leaseId(lease));
      return latest?.owner !== entry.owner || latest?.leaseUntil !== entry.leaseUntil;
    } catch {
      return false;
    }
  }

  /** @override */
  protected async release(lease: string): Promise<void> {
    const leaseUntil = this.leaseUntil.get(lease);
    if (leaseUntil === undefined) return;
    this.leaseUntil.delete(lease);
    try {
      await useRegistry().patch(
        this.leaseId(lease),
        { leaseUntil: 0, owner: this.getInstanceId() },
        "leaseUntil",
        leaseUntil
      );
    } catch (err) {
      // Lost the lease meanwhile: it is not ours to clear
      const held = { owner: this.getInstanceId(), leaseUntil };
      if (!(err instanceof UpdateConditionFailError) && !(await this.leaseChanged(lease, held))) throw err;
    }
  }
}
