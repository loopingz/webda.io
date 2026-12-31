import { CancelablePromise } from "@webda/utils";
import { Core } from "../core/core.js";
import { runWithInstanceStorage, useInstanceStorage } from "../core/instancestorage.js";
import { Application } from "./application.js";

/**
 * Run the application by creating a Core instance, initializing it, and stopping it on SIGINT or SIGTERM
 * (Kubernetes stops pods with SIGTERM).
 * @param application - the application instance
 * @returns the result
 */
export async function runApplication(application: Application): Promise<void> {
  return runWithInstanceStorage({}, async () => {
    useInstanceStorage().application = application;
    await application.load();
    const core = new Core(application);
    let interrupted = false;
    const interrupt = async (signal: string) => {
      // Later signals are ignored while shutting down
      if (interrupted) return;
      interrupted = true;
      console.log(`Received ${signal}. Cancelling all interuptables.`);
      let code = 0;
      try {
        await Promise.all([...CancelablePromise.promises].map(p => p.cancel()));
        await core.stop();
      } catch (err) {
        console.error("The application did not stop properly", err);
        code = 1;
      }
      process.exit(code);
    };
    process.on("SIGINT", () => void interrupt("SIGINT"));
    process.on("SIGTERM", () => void interrupt("SIGTERM"));
    await core.init();
  });
}

// Register the runner on Application to break the circular dependency
Application._runner = runApplication;
