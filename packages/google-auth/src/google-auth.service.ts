import { timingSafeEqual } from "node:crypto";
import {
  type AuthResult,
  type EventWithContext,
  type ResolvedIdentity,
  SecretString,
  useContext,
  WebdaError
} from "@webda/core";
import {
  EmailDomainNotAllowed,
  emailDomain,
  type OAuthAuthorizationRequest,
  type OAuthCallbackRequest,
  OAuthProvider,
  OAuthProviderParameters,
  type OAuthTokenRequest,
  safeErrorReason,
  TokenInvalid
} from "@webda/auth";
import { CodeChallengeMethod, type Credentials, OAuth2Client, type TokenPayload } from "google-auth-library";

/** A Google that does not answer never holds a request: 3 s for each of the attempts of the library */
const TRANSPORT = { timeout: 3000 };

/** How long a failure to get the Google certificates is remembered (ms) */
const CERTIFICATES_RETRY = 10000;

/** Emitted with the Google credentials of a successful login */
export interface EventGoogleOAuthToken extends EventWithContext {
  /**
   * Credentials: from the code exchange (browser flow), or as sent to `Auth.Google.Token` (`tokens`, or
   * `{ id_token }` for a bare token). Only the ID token is verified: treat the other values as client-provided on
   * the token operation
   */
  tokens: Credentials;
}

/** Events of GoogleAuthentication */
export type GoogleAuthEvents = {
  "GoogleAuth.Tokens": EventGoogleOAuthToken;
};

/**
 * Google login parameters
 * https://developers.google.com/identity/protocols/oauth2/openid-connect
 */
export class GoogleParameters extends OAuthProviderParameters {
  /**
   * Google OAuth client id (web application)
   */
  declare client_id: string;
  /**
   * Google OAuth client secret
   *
   * Can be encrypted with `webda config encrypt`
   */
  declare client_secret: string | SecretString;
  /**
   * Scopes requested from Google
   * @default ["openid", "email", "profile"]
   */
  declare scope?: string[];
  /**
   * Type of access: "offline" also returns a refresh token (stored encrypted in the ident tokens)
   * @default "online"
   */
  access_type?: "online" | "offline";
  /**
   * Other client ids whose ID tokens `Auth.Google.Token` accepts (for example Android/iOS client ids)
   * @default []
   */
  audiences?: string[];
  /**
   * Only accept Google Workspace accounts of this domain (the `hd` claim of the ID token); also sent as a hint to
   * the account chooser
   */
  hostedDomain?: string;
  /**
   * Additional authorization url parameters (for example `prompt`, `login_hint`); cannot override `state`,
   * `redirect_uri`, `scope`, `access_type`, `response_type`, `code_challenge*`, `nonce` nor `hd`
   * See https://developers.google.com/identity/protocols/oauth2/openid-connect#authenticationuriparameters
   */
  auth_options?: Record<string, any>;

  /**
   * Load operation
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.access_type ??= "online";
    this.scope ??= ["openid", "email", "profile"];
    this.audiences ??= [];
    return this;
  }
}

/**
 * Sign in with Google (OpenID Connect)
 *
 * The browser flow (`GET /auth/google`, `GET /auth/google/callback`) uses PKCE and a nonce, exchanges the code and
 * verifies the returned ID token for `client_id`. `Auth.Google.Token` accepts a Google ID token, as `token` or as
 * the `id_token` of `tokens` (v3 body), whose audience is `client_id` or one of `audiences` (never an access
 * token). Credentials are stored encrypted on the ident and emitted with `GoogleAuth.Tokens` after the login.
 * @WebdaModda GoogleAuthentication
 */
export class GoogleAuthentication<T extends GoogleParameters = GoogleParameters> extends OAuthProvider<
  T,
  GoogleAuthEvents
> {
  /**
   * Parameters
   */
  static Parameters = GoogleParameters;

  /**
   * Provider name
   */
  readonly providerName = "google";

  /** Client verifying ID tokens: one per service so the Google certificates cache is reused */
  protected verifier?: GoogleVerifier;

  /**
   * @override
   */
  getLiveParameters(): string[] {
    return [...super.getLiveParameters(), "hostedDomain"];
  }

  /** @override */
  async init(): Promise<this> {
    await super.init();
    this.verifier = this.createVerifier();
    return this;
  }

  /** @override */
  computeParameters(): void {
    super.computeParameters();
    if (this.verifier) this.verifier = this.createVerifier();
  }

  /**
   * Create the client verifying the ID tokens
   * @returns the client
   */
  protected createVerifier(): GoogleVerifier {
    return new GoogleVerifier({ clientId: this.parameters.client_id, transporterOptions: TRANSPORT });
  }

  /**
   * Get a Google OAuth client for the authorization url and the code exchange
   * @param redirectUri - callback url
   * @returns a Google OAuth client for the authorization url and the code exchange
   */
  protected getClient(redirectUri?: string): OAuth2Client {
    return new OAuth2Client({
      clientId: this.parameters.client_id,
      clientSecret: SecretString.from(this.parameters.client_secret, "GoogleAuthentication.client_secret"),
      redirectUri,
      transporterOptions: TRANSPORT
    });
  }

  /**
   * Get the Google authorization url
   * @param request - authorization request
   * @returns the Google authorization url
   */
  getAuthorizationUrl(request: OAuthAuthorizationRequest): string {
    const { auth_options, access_type, hostedDomain } = this.parameters;
    // Google has no value for a new login: the user confirms the account instead of coming back without a page
    const prompts = `${auth_options?.prompt ?? ""}`.split(" ").filter(p => p && p !== "none" && p !== "select_account");
    return this.getClient(request.redirectUri).generateAuthUrl({
      ...(auth_options ?? {}),
      access_type,
      scope: request.scope,
      state: request.state,
      redirect_uri: request.redirectUri,
      response_type: "code",
      code_challenge_method: CodeChallengeMethod.S256,
      code_challenge: request.codeChallenge,
      nonce: request.nonce,
      ...(request.prompt ? { prompt: [...prompts, "select_account"].join(" ") } : {}),
      ...(hostedDomain ? { hd: hostedDomain } : {})
    } as any);
  }

  /**
   * Exchange the code with the PKCE verifier, verify the returned ID token for `client_id` and its nonce
   * @param request - code exchange
   * @returns the identity, with the credentials of the exchange
   */
  async handleCallback(request: OAuthCallbackRequest): Promise<ResolvedIdentity> {
    let tokens: Credentials;
    try {
      ({ tokens } = await this.getClient(request.redirectUri).getToken({
        code: request.code,
        codeVerifier: request.codeVerifier,
        redirect_uri: request.redirectUri
      }));
    } catch (err) {
      this.log("WARN", "Google code exchange failed:", safeErrorReason(err));
      throw new TokenInvalid("Code exchange failed");
    }
    if (!tokens?.id_token) {
      throw new TokenInvalid("Google returned no ID token: the 'openid' scope is required");
    }
    const payload = await this.verifyIdToken(tokens.id_token, [this.parameters.client_id]);
    if (typeof payload.nonce !== "string" || !sameSecret(payload.nonce, request.nonce)) {
      throw new TokenInvalid("ID token nonce mismatch");
    }
    return this.toIdentity(payload, tokens);
  }

  /**
   * Verify a Google ID token sent by a client, as `token` or `tokens.id_token`
   * @param request - token request
   * @returns the identity, with the credentials sent in `tokens`
   */
  async handleToken(request: OAuthTokenRequest): Promise<ResolvedIdentity> {
    const fromTokens = request.tokens?.id_token;
    if (request.token && fromTokens !== undefined && fromTokens !== request.token) {
      throw new WebdaError.BadRequest("token and tokens.id_token differ");
    }
    const idToken = request.token ?? fromTokens;
    if (typeof idToken !== "string" || !idToken) {
      throw new TokenInvalid("A Google ID token is required");
    }
    const payload = await this.verifyIdToken(idToken, [
      this.parameters.client_id,
      ...(this.parameters.audiences ?? [])
    ]);
    return this.toIdentity(payload, request.tokens as Credentials);
  }

  /**
   * Emit `GoogleAuth.Tokens` once the login succeeded
   * @param identity - the identity
   * @param _result - the result
   * @param source - browser callback or token operation
   * @param request - the token operation request
   */
  protected async onAuthenticated(
    identity: ResolvedIdentity,
    _result: AuthResult,
    source: "callback" | "token",
    request?: OAuthTokenRequest
  ): Promise<void> {
    const tokens = source === "token" ? (request?.tokens ?? { id_token: request?.token }) : identity.tokens;
    await this.emit("GoogleAuth.Tokens", { tokens, context: useContext() } as EventGoogleOAuthToken);
  }

  /**
   * Verify an ID token: signature, expiry, issuer (google-auth-library), audience and hosted domain
   * @param idToken - ID token
   * @param audiences - accepted audiences
   * @returns the payload
   * @throws TokenInvalid when the token does not verify
   * @throws EmailDomainNotAllowed when `hostedDomain` is set and the token is not from that domain
   */
  protected async verifyIdToken(idToken: string, audiences: string[]): Promise<TokenPayload> {
    const audience = audiences.filter(a => typeof a === "string" && a);
    // Without audience the library would skip the check: never verify without one
    if (!audience.length) {
      throw new TokenInvalid("No audience configured");
    }
    this.verifier ??= new GoogleVerifier({ clientId: this.parameters.client_id, transporterOptions: TRANSPORT });
    if (!isMeantFor(idToken, audience, this.verifier.issuers)) {
      throw new TokenInvalid();
    }
    let payload: TokenPayload | undefined;
    try {
      const ticket = await this.verifier.verifyIdToken({
        idToken,
        audience: audience.length === 1 ? audience[0] : audience
      });
      payload = ticket.getPayload();
    } catch (err) {
      // The library messages contain the token or its payload: only the error class is logged
      this.log("WARN", "Google ID token verification failed:", safeErrorReason(err));
      throw new TokenInvalid();
    }
    if (!payload?.sub) {
      throw new TokenInvalid("ID token has no subject");
    }
    const hostedDomain = this.parameters.hostedDomain?.trim().toLowerCase();
    if (hostedDomain && payload.hd?.toLowerCase() !== hostedDomain) {
      throw new EmailDomainNotAllowed("Google account is not from the hosted domain");
    }
    return payload;
  }

  /**
   * Convert to identity: the address is verified only when Google is authoritative for it, which is for `@gmail.com` and
   * for the domain of the Workspace account. Any other address was checked once, and may have another owner since
   * @param payload - verified ID token payload
   * @param tokens - credentials to store
   * @returns the identity
   */
  protected toIdentity(payload: TokenPayload, tokens?: Credentials): ResolvedIdentity {
    const domain = emailDomain(payload.email ?? "");
    const authoritative = !!domain && (domain === "gmail.com" || domain === payload.hd?.trim().toLowerCase());
    return {
      provider: this.providerName,
      providerUid: payload.sub,
      email: payload.email,
      emailVerified: payload.email_verified === true && authoritative,
      profile: { name: payload.name, picture: payload.picture, locale: payload.locale, hd: payload.hd },
      tokens,
      amr: ["oauth"]
    };
  }
}

/**
 * Verifies the ID tokens. Requests that arrive together share one download of the Google certificates, and a failed one
 * is not tried again at once: anybody can send tokens to verify
 */
export class GoogleVerifier extends OAuth2Client {
  /** Download in progress */
  protected fetching?: ReturnType<OAuth2Client["getFederatedSignonCertsAsync"]>;
  /** Last failed download */
  protected failure?: { error: unknown; until: number };

  /** @override */
  async getFederatedSignonCertsAsync(): ReturnType<OAuth2Client["getFederatedSignonCertsAsync"]> {
    if (this.failure && Date.now() < this.failure.until) {
      throw this.failure.error;
    }
    this.fetching ??= super
      .getFederatedSignonCertsAsync()
      .catch(error => {
        this.failure = { error, until: Date.now() + CERTIFICATES_RETRY };
        throw error;
      })
      .finally(() => (this.fetching = undefined));
    return this.fetching;
  }
}

/**
 * Whether a token, not verified yet, names an accepted issuer and audience: another one is refused without a request to
 * Google
 * @param idToken - ID token
 * @param audiences - accepted audiences
 * @param issuers - accepted issuers
 * @returns false for anything else, a value that is not a JWT included
 */
function isMeantFor(idToken: string, audiences: string[], issuers: string[]): boolean {
  try {
    const { iss, aud } = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString());
    return issuers.includes(iss) && audiences.includes(aud);
  } catch {
    return false;
  }
}

/**
 * Constant-time comparison
 * @param a - received value
 * @param b - expected value
 * @returns true when equal
 */
function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export default GoogleAuthentication;
