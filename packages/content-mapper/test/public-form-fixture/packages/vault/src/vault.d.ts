/** A behavior of a package built by a former compiler, which did not mark what it generated. */
export declare class FormerCredential {
  changedAt: number;
  /** @serverOnly */
  hash: string;
  get parent(): any;
  toJSON(): Record<string, any>;
}

/** An object of another package, whose JSON form names what its class keeps for the server. */
export declare class Restated {
  label: string;
  /** @serverOnly */
  hash: string;
  toJSON(): { label: string; hash: string };
}
