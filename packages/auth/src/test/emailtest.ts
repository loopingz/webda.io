import { runAsSystem, useService } from "@webda/core";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { AuthTest } from "./authtest.js";
import { addStubProviders } from "./stubprovider.js";
import type { Authentication } from "../authentication.service.js";
import type { EmailPasswordProvider } from "../email/emailpassword.service.js";

/**
 * Base class for email/password provider specs, using the full test/config.json
 */
export abstract class EmailTest extends AuthTest {
  auth: Authentication;
  email: EmailPasswordProvider;

  /** @override */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    // test/config.json declares a "google" provider of this type
    addStubProviders(app, "google");
  }

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    this.auth = useService("Authentication" as any);
    this.email = useService("emailAuth" as any);
    const params = this.email.getParameters();
    params.verification = "after";
    // A fixed delay: what a spec asserts right after the free attempts does not depend on how long a hash takes
    params.throttle = { resendDelay: 14400000, failedBeforeDelay: 3, lockout: 900000, delay: 900000 };
    params.password = { policy: ".{8,}" };
    // Cheap hashes: what they cost by default is tested in core
    params.hashing = { cost: 10 };
    this.email.resolve();
  }

  /**
   * @param email - normalised email
   * @returns the attempts of the unknown sources counted on it
   */
  async attemptsOn(email: string): Promise<number> {
    const { ref } = await (this.email as any).logins.keys({ email, source: "", network: "", known: false });
    return (await runAsSystem(() => ref.getOrNull()))?.attempts ?? 0;
  }

  /**
   * @returns the url of the last sent email
   */
  lastMailUrl(): string {
    return this.mailer.sent[this.mailer.sent.length - 1].replacements.url;
  }

  /**
   * @param url - an emailed link
   * @returns its token query parameter
   */
  tokenOf(url: string): string {
    const token = new URL(url, "http://localhost").searchParams.get("token");
    if (!token) throw new Error("Email link has no token");
    return token;
  }
}
