import { Model } from "../models/index.js";
import { Action } from "./decorators.js";

const HIDDEN = true;

export default class extends Model {
  name: string;

  @Action({ hidden: HIDDEN })
  anonymous() {}
}
