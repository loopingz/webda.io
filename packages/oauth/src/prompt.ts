import { OAuthError } from "./errors.js";

/** Values of the `prompt` parameter the server implements (OpenID Connect Core §3.1.2.1) */
export const PROMPT_VALUES = ["none", "login", "consent", "select_account"];

/** What an authorization request asks of the user */
export interface PromptRequest {
  /** No page may be shown */
  silent: boolean;
  /** The user logs in again, whatever the age of the login */
  login: boolean;
  /** The consent page is shown, whatever was remembered */
  consent: boolean;
  /** Oldest login accepted (ms since epoch), when the request limits it */
  requireAuthAfter?: number;
}

/**
 * Return a parameter of an authorization request
 * @param query - query of the request
 * @param name - parameter
 * @returns its value, undefined when absent or empty (RFC 6749 §3.1)
 * @throws OAuthError invalid_request when it is repeated: one of the values would be ignored in silence
 */
function single(query: URLSearchParams, name: string): string | undefined {
  const values = query.getAll(name);
  if (values.length > 1) throw new OAuthError("invalid_request", `Repeated ${name}`);
  return values[0] || undefined;
}

/**
 * Read the `prompt` and `max_age` parameters of an authorization request. A value the server does not implement is
 * refused: the client relies on it, and would not know that it was ignored
 * @param query - query of the request
 * @param now - time of the request (ms)
 * @returns what is asked of the user
 * @throws OAuthError invalid_request for a value that is unknown, malformed or combined with `none`
 */
export function parsePrompt(query: URLSearchParams, now: number): PromptRequest {
  const values = (single(query, "prompt") ?? "").split(" ").filter(Boolean);
  if (values.some(value => !PROMPT_VALUES.includes(value))) {
    throw new OAuthError("invalid_request", "Unsupported prompt value");
  }
  const silent = values.includes("none");
  if (silent && new Set(values).size > 1) {
    throw new OAuthError("invalid_request", "prompt=none is not combined with another value");
  }
  const maxAge = single(query, "max_age");
  if (maxAge !== undefined && !/^\d{1,10}$/.test(maxAge)) {
    throw new OAuthError("invalid_request", "max_age is a number of seconds");
  }
  // The server keeps one account per browser session: choosing another one is a login
  const login = values.includes("login") || values.includes("select_account") || Number(maxAge) === 0;
  const age = maxAge === undefined ? undefined : now - Number(maxAge) * 1000;
  return { silent, login, consent: values.includes("consent"), requireAuthAfter: login ? now : age };
}
