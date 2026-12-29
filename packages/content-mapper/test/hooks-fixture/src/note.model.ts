import { Model } from "../models/index.js";

function Action(target: unknown, name: string): void {}

/**
 * A model written for Webda 3: what nothing calls anymore is reported
 * @WebdaModel
 */
export class Note extends Model {
  title: string;
  attributePermission(key: string, value: unknown, mode: string): unknown {
    return mode === "READ" && key === "secret" ? undefined : value;
  }
  async validate(): Promise<void> {}
  async checkAct(): Promise<void> {}
  _onSave = async (): Promise<void> => {};
}

/**
 * Only its own methods, not the ones it inherits
 * @WebdaModel
 */
export class Child extends Note {
  async _onDeleted(): Promise<void> {}
}

/**
 * The same names, for something else
 * @WebdaModel
 */
export class Other extends Model {
  _onGet: string;
  static async _onUpdate(): Promise<void> {}
  @Action
  async validate(): Promise<void> {}
}
