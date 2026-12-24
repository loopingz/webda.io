import { Restrict } from "./decorators.js";

/** Not checked: a spec is not part of the module */
@Restrict("nothing")
export class SpecModel {}
