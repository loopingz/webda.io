/** No place was found in time */
export class NoPlace extends Error {}

/** A request that has, or waits for, a place */
interface Holder {
  /** Groups the request counts in */
  groups: string[];
  /** What only one request at a time may use */
  alone?: string;
  /** Give the place to a request that waits */
  start?: () => void;
}

/**
 * Places shared by what may run at the same time. Who finds none waits for one, first come first served, and at most as
 * many wait as there are places
 */
export class Places {
  /** What has a place */
  protected running = new Set<Holder>();
  /** What waits for one, in order of arrival */
  protected waiting = new Set<Holder>();

  /**
   * Create places, all of them free
   * @param max - number of places
   */
  constructor(protected max: number) {}

  /**
   * Change the number of places: what has one keeps it, what waits gets the new ones
   * @param max - number of places
   */
  resize(max: number): void {
    this.max = max;
    for (const next of [...this.waiting]) {
      if (this.isFree(next)) next.start!();
    }
  }

  /**
   * Count what a group holds
   * @param group - group
   * @returns places the group has or waits for
   */
  held(group: string): number {
    return [...this.running, ...this.waiting].filter(holder => holder.groups.includes(group)).length;
  }

  /**
   * Take a place
   * @param groups - groups the request counts in
   * @param wait - longest wait (ms), 0 to not wait
   * @param alone - what only one request at a time may use
   * @returns function that gives the place back
   * @throws NoPlace when there is none in time, synchronously when it does not wait
   */
  take(groups: string[], wait: number, alone?: string): Promise<() => void> {
    const holder: Holder = { groups, alone };
    if (this.isFree(holder)) return Promise.resolve(this.enter(holder));
    if (wait <= 0 || this.waiting.size >= this.max) throw new NoPlace();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(holder);
        reject(new NoPlace());
      }, wait);
      holder.start = () => {
        clearTimeout(timer);
        this.waiting.delete(holder);
        resolve(this.enter(holder));
      };
      this.waiting.add(holder);
    });
  }

  /**
   * Whether a request may start
   * @param holder - request
   * @returns true when there is a place for it, and nothing uses what it uses alone
   */
  protected isFree(holder: Holder): boolean {
    const running = [...this.running];
    return (
      running.length < this.max && (holder.alone === undefined || running.every(other => other.alone !== holder.alone))
    );
  }

  /**
   * Give a place to a request
   * @param holder - request
   * @returns function that gives the place back to the ones who wait
   */
  protected enter(holder: Holder): () => void {
    this.running.add(holder);
    return () => {
      this.running.delete(holder);
      for (const next of [...this.waiting]) {
        if (this.isFree(next)) next.start!();
      }
    };
  }
}
