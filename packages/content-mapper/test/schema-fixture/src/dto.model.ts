/**
 * Models exercising the three views a model is described by.
 *
 * `Input` uses `fromDto` and setter parameter types, `Output` uses `toDto`
 * and getter return types, `Stored` uses `toJSON`. The asymmetric accessor is
 * the shape the content mapper generates, so the read/write distinction is
 * the point rather than a detail.
 */

/** A link that serialises to its key, the way `ModelLink` does. */
export class Link {
  key: string = "";

  /**
   * Serialise to the key.
   * @returns the key
   */
  toJSON(): string {
    return this.key;
  }
}

/** Never supplied by a client. */
export class Computed {
  value: number = 0;

  /**
   * Refuse construction from a DTO.
   * @param data - nothing is accepted
   * @returns never
   */
  static fromDto(data: never): Computed {
    return data;
  }
}

/**
 * Server-owned, so it is not part of the Input schema.
 * @readOnly
 */
export class Audit {
  at: string = "";
}

/** Presented differently from how it is stored. */
export class Money {
  cents: number = 0;

  /**
   * Present as a formatted string.
   * @returns the formatted amount
   */
  toDto(): string {
    return `${this.cents / 100}`;
  }
}

/** A model covering every branch of the three views. */
export class Invoice {
  /** Plain data, present everywhere. */
  reference: string;
  /** Serialises to a string through `toJSON`. */
  customer: Link;
  /** Dropped from Input: `fromDto` takes `never`. */
  computed: Computed;
  /** Dropped from Input: the class is `@readOnly`. */
  audit: Audit;
  /** A string in Output, an object in Stored. */
  total: Money;

  /** Widened on the way in, narrow on the way out — the mapper's shape. */
  get issuedAt(): Date {
    return new Date();
  }

  set issuedAt(value: string | number | Date) {
    void value;
  }

  /** Getter-only, so it cannot be supplied. */
  get label(): string {
    return this.reference;
  }
}

/** A model that states its stored form explicitly. */
export class Receipt {
  amount: number;

  /**
   * Store only the amount.
   * @returns the stored shape
   */
  toJSON(): { amount: number } {
    return { amount: this.amount };
  }

  /**
   * Accept an input DTO explicitly.
   * @param data - input shape
   */
  fromDto(data: { amount: number }): void {
    this.amount = data.amount;
  }
}

/** A model with a plain text attribute, kept as the client sent it. */
export class Memo {
  /**
   * Never rendered as HTML.
   * @sanitize none
   */
  title: string;
  /** Sanitized, the default. */
  body: string;
}

/** Resolves to the key itself for a single key, to a picked object for several. */
type KeyOf<K, T extends keyof K> = [T] extends [infer U] ? ([U] extends [T] ? K[T] : Pick<K, T>) : never;

/** A keyed entity, as `Storable` declares its primary key. */
interface Keyed {
  uuid: string;
  keys: "uuid";
}

/** A generic owner, as `AbstractOwnerModel<T>` is. */
export abstract class GenericOwner<T extends Keyed> {
  /** The owner, read back as the full entity. */
  get owner(): T {
    return undefined as unknown as T;
  }

  /** Accepted by key: the setter still mentions the class's own `T`. */
  set owner(value: string | KeyOf<T, T["keys"]>) {
    void value;
  }
}

/** Instantiates the owner, as `OwnerModel` does with `User`. */
export class OwnedThing extends GenericOwner<Keyed> {
  name: string;
}

/** A model with a field that never leaves the server. */
export class Account {
  /** Plain data, present everywhere. */
  login: string;
  /**
   * Only stored: never sent, never accepted.
   * @serverOnly
   */
  passwordHash: string;
  /**
   * Sent, never accepted.
   * @readOnly
   */
  lastLogin: string;
  /** The Webda 3 prefixes mean nothing to the schemas. */
  __legacy: string;
  _legacy: string;
}

/** A credential held by a model, with a part that never leaves the server. */
export class Credential {
  /**
   * Only stored.
   * @serverOnly
   */
  hash?: string;
  /** Sent. */
  changedAt?: number;
}

/** A model writing its own stored form: its `@serverOnly` attributes are read from its declaration. */
export class Vault {
  /** Plain data. */
  label: string;
  /**
   * Only stored.
   * @serverOnly
   */
  secret: string;
  /** Holds a server-only attribute. */
  credential: Credential;
  /** Holds none. */
  tags: string[];

  /**
   * @returns the stored form
   */
  toJSON(): any {
    return { ...this };
  }
}
