import { Service, ServiceParameters } from "@webda/core";
import { DeepPartial } from "@webda/utils";

export class ReminderParameters extends ServiceParameters {
  /** Hours between two reminders */
  interval: number;
  channel?: string;

  constructor(params: DeepPartial<ReminderParameters>) {
    super(params);
    this.interval ??= 24;
    this.channel = params.channel ?? "email";
  }
}

export class DigestParameters extends ReminderParameters {
  size = 10;
}

/** @WebdaModda */
export class Reminder extends Service<ReminderParameters> {
  /**
   * @override
   */
  loadParameters(params: DeepPartial<ReminderParameters>): ReminderParameters {
    return new ReminderParameters(params);
  }

  async remind() {}
}

/** @WebdaModda */
export class Digest extends Service<DigestParameters> {
  loadParameters(params: any) {
    return new DigestParameters(params);
  }
}

/** @WebdaModda */
export class Custom extends Service<ReminderParameters> {
  loadParameters(params: any) {
    const parameters = new ReminderParameters(params);
    parameters.channel = this.getName();
    return parameters;
  }
}
