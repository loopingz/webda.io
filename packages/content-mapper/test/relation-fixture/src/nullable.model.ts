import type {
  BelongTo,
  Contains,
  ModelLink,
  ModelLinksAny,
  ModelLinksArray,
  ModelLinksSimpleArray,
  ModelParent,
  ModelRelated,
  ModelsMapped,
  OneToMany,
  RelateTo
} from "../models/index.js";
import { Model, UuidModel, WEBDA_PRIMARY_KEY } from "../models/index.js";
import type { Author, Post, Tag } from "./blog.model.js";

/** A nullable relation behind an alias */
type Maybe<T> = RelateTo<T> | null;
/** An alias that holds the model */
type Owner = BelongTo<Author>;
/** An alias that gives its parameters in another order, and one by default */
type Swapped<K extends string, T = Post> = OneToMany<T, Shelf, K>;

/** The attribute of a relation, behind a name */
type Linked = "author";

/** @WebdaModel */
export class Shelf extends UuidModel {
  named: ModelRelated<Post, Shelf, Linked> | null;
  /** @OnDelete RESTRICT */
  owner: ModelLink<Author> | null;
  /** @OnDelete SET_NULL */
  reader: undefined | RelateTo<Author>;
  keeper: (ModelLink<Author>) | null | undefined;
  /** @OnDelete CASCADE */
  lender: Maybe<Author>;
  tags: ModelLinksSimpleArray<Tag> | null;
  labels: Contains<Tag> | undefined;
  weighted: ModelLinksArray<Tag, { weight: number }> | null;
  posts: ModelRelated<Post, Shelf, 'author'> | null;
  swapped: Swapped<`editor`>;
  mapped: ModelsMapped<Post, 'author', ('uuid' | "title")> | undefined;
  any: ModelLinksAny<object, Author> | null;
  /** Not a relation at all */
  note: string | null;
  count = 0;
}

/** @WebdaModel */
export class Loan extends UuidModel {
  /** @OnDelete RESTRICT */
  shelf: ModelParent<Shelf> | null;
}

/** @WebdaModel */
export class Receipt extends Model {
  owner: Owner | undefined;
  at: string;
  [WEBDA_PRIMARY_KEY]: readonly ['owner', "at"];
}
