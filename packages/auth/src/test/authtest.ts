import { callOperation, HttpContext, runWithContext, WebContext } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { DebugMailer } from "@webda/core/lib/services/debugmailer.service.js";

/**
 * Base class for @webda/auth specs
 */
export abstract class AuthTest extends WebdaApplicationTest {
  mailer: DebugMailer;

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    this.mailer = this.getService<any>("DefinedMailer") as DebugMailer;
    if (this.mailer) this.mailer.sent = [];
  }

  /** @override */
  async afterEach() {
    this.restoreClock?.();
    this.restoreClock = undefined;
    await super.afterEach();
  }

  /** Client address of the requests made by {@link op}, none by default */
  clientIp?: string;

  /** Response cookies of the last request made by {@link op}, by name */
  responseCookies: Record<string, { value: string; options?: any }> = {};

  /** Restore `Date.now` once {@link elapse} moved it */
  private restoreClock?: () => void;

  /**
   * Let time pass without waiting for it: `Date.now()` is moved forward until the end of the test.
   *
   * Expirations and lockouts only compare timestamps, so they do not need a real pause.
   * @param ms - milliseconds to add to the clock
   */
  elapse(ms: number): void {
    const current = Date.now;
    this.restoreClock ??= function restoreClock() {
      Date.now = current;
    };
    Date.now = function now() {
      return current() + ms;
    };
  }

  /**
   * @param body - request body
   * @returns a fresh web context with a session
   */
  async ctx(body: any = {}): Promise<WebContext> {
    const ctx = await this.newContext<WebContext>(body);
    ctx.newSession();
    return ctx;
  }

  /**
   * Run code inside a context
   * @param ctx - context
   * @param fn - code
   * @returns fn result
   */
  inContext<T>(ctx: WebContext, fn: () => Promise<T>): Promise<T> {
    return runWithContext(ctx, fn);
  }

  /**
   * Call an operation by id and parse its JSON output.
   *
   * Input is passed as the request body: a fresh `WebContext` is created for every call (the
   * input and the output are cached per context) and carries the session of `ctx`. The session
   * is copied back to `ctx` afterwards so a login in one call is visible in the next one.
   * Operations with an input schema receive the body fields as positional arguments, others
   * receive the body object as their single argument.
   * @param operationId - e.g. "Auth.Email.Login"
   * @param input - operation input (request body)
   * @param ctx - context to reuse (keeps the session between calls)
   * @param headers - request headers, a JSON request by default
   * @returns parsed output
   */
  async op<T = any>(
    operationId: string,
    input: any = {},
    ctx?: WebContext,
    headers: Record<string, string> = { "content-type": "application/json" }
  ): Promise<T | undefined> {
    ctx ??= await this.ctx();
    const http = new HttpContext("test.webda.io", "POST", "/", "http", 80, headers);
    http.setBody(input);
    if (this.clientIp) {
      http.setClientIp(this.clientIp);
    }
    const call = await this.newWebContext<WebContext>(http);
    call.setSession(ctx.getSession());
    try {
      await runWithContext(call, () => callOperation(call, operationId));
    } finally {
      ctx.setSession(call.getSession());
      this.responseCookies = (call.getResponseCookies() as any) ?? {};
    }
    const body = call.getResponseBody();
    return body ? JSON.parse(body.toString()) : undefined;
  }
}
