import type { FormattedExecutionResult } from "graphql";
import { type Client, createClient, type SubscribePayload } from "graphql-ws";
import WebSocket from "ws";

/** The session of the socket is over: its token expired or was revoked */
const SESSION_ENDED = 4401;

/** How to connect */
export interface RenewingClientOptions {
  /** Address of the GraphQL endpoint */
  url: string;
  /**
   * Give the access token of the next connection
   *
   * `renew` is true after the server ended the previous one: use the refresh token, even if the access token looks
   * valid. Throw when that fails: the user has to log in again, and the subscriptions get the error.
   */
  getToken: (renew: boolean) => Promise<string>;
  /**
   * Longest random delay (ms) before the first try: the clients of a server that restarted connect together, so their
   * tokens expire together. It doubles after each try that failed, up to a minute
   */
  maxDelay?: number;
}

/** What a subscription calls */
export interface Handlers<T> {
  /** A value */
  next: (result: FormattedExecutionResult<T>) => void;
  /** Subscribed, for the first time or again: what happened before was not sent, read it */
  subscribed: () => void;
  /** The subscription is over: the user has to log in, or the server refused it */
  error: (error: unknown) => void;
}

/** A client that reads its token at each connection */
export class RenewingClient {
  /** Opens the connections */
  private readonly client: Client;
  /** Token of the current connection, shared by its subscriptions */
  private token?: Promise<string>;
  /** Whether the server ended the previous session */
  private renew = false;

  /**
   * Nothing is opened before the first subscription
   * @param options - how to connect
   */
  constructor(private readonly options: RenewingClientOptions) {
    let authorization: string;
    this.client = createClient({
      url: async () => {
        authorization = `Bearer ${await this.token}`;
        return options.url;
      },
      // A browser cannot set this header: it uses the session cookie, and `getToken` renews the cookie
      webSocketImpl: class extends WebSocket {
        /** @override */
        constructor(address: string, protocols: string[]) {
          super(address, protocols, { headers: { authorization } });
        }
      },
      // `subscribe` below tries again, with a new token
      retryAttempts: 0
    });
    this.client.on("closed", event => {
      this.token = undefined;
      this.renew = (event as { code?: number }).code === SESSION_ENDED;
    });
  }

  /**
   * Subscribe, over as many connections as needed
   * @param payload - the GraphQL subscription
   * @param handlers - what to call
   * @returns a function that ends the subscription
   */
  subscribe<T = Record<string, unknown>>(payload: SubscribePayload, handlers: Handlers<T>): () => void {
    const { getToken, maxDelay = 5000 } = this.options;
    let stopped = false;
    let subscribed = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    let unsubscribe = () => {};
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      unsubscribe();
    };
    const fail = (error: unknown) => {
      if (stopped) return;
      stop();
      handlers.error(error);
    };
    const start = async () => {
      try {
        // Read here: `graphql-ws` would wait forever for an address that cannot be given
        await (this.token ??= getToken(this.renew));
      } catch (error) {
        this.token = undefined;
        fail(error);
        return;
      }
      if (stopped) return;
      unsubscribe = this.client.subscribe<T, Record<string, unknown>>(payload, {
        next: result => {
          failures = 0;
          handlers.next(result);
          // The first value of a subscription tells that the server listens
          if (!subscribed) {
            subscribed = true;
            handlers.subscribed();
          }
        },
        complete: stop,
        error: error => {
          // GraphQL errors: the server refused the subscription
          if (Array.isArray(error)) return fail(error);
          if (stopped) return;
          // The connection is over: 4401, 1013 when the server cannot check the session, network
          subscribed = false;
          timer = setTimeout(start, Math.random() * Math.min(60000, maxDelay * 2 ** failures++));
        }
      });
    };
    void start();
    return stop;
  }

  /**
   * Close the connection
   * @returns once it is closed
   */
  dispose(): void | Promise<void> {
    return this.client.dispose();
  }
}
