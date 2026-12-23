import { Core, OperationContext, Service, useApplication, useCore, useDynamicService, useLogger, useService } from "@webda/core";
import type { Queue } from "./queue";

export class MyService extends Service {
  async run(context: OperationContext) {
    useCore().log("INFO", "Running", useDynamicService("Mailer").getName());
    await useDynamicService<Queue>("MyQueue")
      .sendMessage({ host: useCore().getParameters()?.host });
    useLogger("MyService").log("DEBUG", useApplication());
    return useService("CryptoService");
  }

  async load() {
    return Core.get().getRegistry().get("settings");
  }
}
