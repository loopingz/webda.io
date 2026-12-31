import type { ModelLink, ModelParent, ModelsMapped, RelateTo } from "../models/index.js";
import { ModelLink as Link, UuidModel } from "../models/index.js";
import type { Author, Post } from "./blog.model.js";

/** A relation among other types, behind an alias */
type Either = RelateTo<Author> | RelateTo<Post>;

/** @WebdaBehavior */
export class Stamp {}

/** @WebdaModel */
export class Stamped extends UuidModel {
  stamp: Stamp;
}

/** @WebdaModel */
export class Unreadable extends UuidModel {
  stamp: Stamp | null;
  either: ModelLink<Author> | ModelLink<Post>;
  alias: Either | null;
  list: ModelLink<Author>[];
  pair: readonly [first: ModelLink<Author>, second?: string];
  rest: [string, ...ModelLink<Author>[]];
  optional: [ModelLink<Author>?];
  both: ModelLink<Author> & { since: number };
  later: Promise<ModelParent<Author>>;
  inferred = new Link<Author>();
  /** @ignore */
  ignored: ModelLink<Author>[];
  /** Holds no relation */
  plain: Array<string> | Map<string, number>;
}

/** @WebdaModel */
export class Shortened extends UuidModel {
  // @ts-expect-error a ModelsMapped needs its link and its attributes
  mapped: ModelsMapped<Post>;
}
