import { Core, OperationContext, Service } from "@webda/core";
import type { Queue } from "./queue";

export class MyService extends Service {
  async run(context: OperationContext) {
    Core.get().log("INFO", "Running", Core.get().getService("Mailer").getName());
    await Core.get()
      .getService<Queue>("MyQueue")
      .sendMessage({ host: Core.get().getGlobalParams()?.host });
    this.getWebda().getLogger("MyService").log("DEBUG", context.getWebda().getApplication());
    return context.getWebda().getService("CryptoService");
  }

  async load() {
    return Core.get().getRegistry().get("settings");
  }
}
