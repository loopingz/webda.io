import { Model } from "../models/index.js";

/** A model as the declarations of a package describe it: its `private` members have no type */
export declare class Packaged extends Model {
  private hidden;
  private compute;
  protected kept: string;
  protected check(): boolean;
}
