import { Model } from "../models/index.js";

/**
 * A model stating its dates, under the names it wants
 * @WebdaModel
 */
export class Post extends Model {
  title: string;
  /**
   * Set when the post is created
   * @createdAt
   */
  _creationDate: Date;
  /** @updatedAt */
  modified: Date;
}

/**
 * Inherits the dates of its parent
 * @WebdaModel
 */
export class Article extends Post {
  body: string;
}

/**
 * A model written for Webda 3, which maintained these attributes: reported
 * @WebdaModel
 */
export class Legacy extends Model {
  /** @readOnly */
  _creationDate: Date;
  /** @readOnly */
  _lastUpdate: Date;
  creationDate: Date;
  lastUpdate: Date;
  private lastUpdated: Date;
  static creationDate: Date;
}

/**
 * States them twice, and on something that is not a date
 * @WebdaModel
 */
export class Broken extends Model {
  /** @createdAt */
  first: Date;
  /** @createdAt */
  second: Date;
  /** @updatedAt */
  counter: number;
}
