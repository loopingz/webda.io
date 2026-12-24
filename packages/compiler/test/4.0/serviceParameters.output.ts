import { Service, ServiceParameters } from "@webda/core";
import { DeepPartial } from "@webda/utils";

export class ReminderParameters extends ServiceParameters {
  /** Hours between two reminders */
  interval: number;
  channel?: string;

  load(params: DeepPartial<ReminderParameters> = {}): this {
    super.load(params);
    this.interval ??= 24;
    this.channel = params.channel ?? "email"; // the default channel
    return this;
  }
}

export class DigestParameters extends ReminderParameters {
  size = 10;
}

/** @WebdaModda */
export class Reminder extends Service<ReminderParameters> {
  static Parameters = ReminderParameters;

  async remind() {}
}

/** @WebdaModda */
export class Digest extends Service<DigestParameters> {
  static Parameters = DigestParameters;
}

/** @WebdaModda */
export class Custom extends Service<ReminderParameters> {
  loadParameters(params: any) {
    const parameters = new ReminderParameters(params);
    parameters.channel = this.getName();
    return parameters;
  }
}

/** @WebdaModda */
export class Reloaded extends Service<ReminderParameters> {
  static Parameters = ReminderParameters;

  reload(params: any) {
    this.parameters = this.loadParameters(params);
  }
}
