import { Cron, Operation, Service } from "@webda/core";
import { Cron as Every } from "@webda/core";
import { Cron as Timer } from "other-scheduler";

/** @WebdaModda */
export class MyService extends Service {
  /**
   * Without argument
   */
  @Cron("0 3 * * *", "Nightly")
  async nightly() {}

  // Named from the parameters
  @Cron("0 3 * * *", "Nightly", true, "eu") // Europe first
  async reconcile(full: boolean, region: string) {}

  @Every("0 4 * * *", "Aliased", /* size */ 10)
  async aliased(size: number = 5, region?: string) {}

  @Cron("0 5 * * *", "First", "eu")
  @Cron("0 6 * * *", "Second", "us")
  async twice(region: string) {}

  @Cron("0 7 * * *", "Internal", true)
  private async internal(full: boolean) {}
}

/** @WebdaModda */
export class ExposedService extends Service {
  @Operation({ hidden: true })
  @Cron("0 3 * * *", "Nightly")
  async nightly() {}

  @Cron("0 3 * * *", "Nightly", true)
  @Operation()
  async below(full: boolean) {}

  @Operation()
  @Cron("0 3 * * *", "Nightly", { full: true, region: "eu" })
  async migrated(full: boolean, region: string) {}
}

/** @WebdaModda */
export class SkippedService extends Service {
  @Cron("0 3 * * *", "Too many", true, "eu")
  async tooMany(full: boolean) {}

  @Cron("0 3 * * *", "Destructured", { full: true }, "eu")
  async destructured({ full }: { full: boolean }, region: string) {}

  @Cron("0 3 * * *", "Rest", "eu", "us")
  async rest(...regions: string[]) {}

  @Cron("0 3 * * *", "Spread", ...["eu", "us"])
  async spread(first: string, second: string) {}

  @Cron("0 3 * * *", "Options", { full: true })
  async options(options: { full: boolean }) {}

  @Cron("0 3 * * *", "Missing", true)
  async missing(full: boolean, region: string) {}

  @Cron("0 3 * * *", "Ambiguous", { filter: "open" })
  async ambiguous(filter: { filter: string }) {}

  @Timer("0 3 * * *", "Other package", true)
  async other(full: boolean) {}
}
