import {
  type Ident,
  parseEmailAddress,
  type ProviderInfo,
  type ResolvedIdentity,
  type Service,
  useDynamicService
} from "@webda/core";
import type { Authentication } from "./authentication.service.js";
import { EmailDomainNotAllowed } from "./errors.js";

/** A login method plugged into {@link Authentication} */
export interface AuthProvider extends Service {
  /** Unique provider name, used in ident keys ("email", "google") */
  readonly providerName: string;
  /**
   * Get what clients see in Auth.Providers
   * @returns what clients see in Auth.Providers
   */
  getPublicInfo(): ProviderInfo;
  /**
   * Email rules of this provider; when absent, Authentication reads the provider service parameters
   * @returns the email policy
   */
  getEmailPolicy?(): ProviderEmailPolicy;
  /**
   * Called on the provider of an address that an account loses, because somebody else proved it
   * @param email - address removed from the account
   * @param to - proven address of the owner of the account
   */
  addressReleased?(email: string, to: string): void;
  /**
   * Called on the email provider when an identity is added to an account
   * @param ident - linked ident
   * @param to - address of the owner of the account
   */
  identityLinked?(ident: Ident, to: string): void;
}

/** Per-provider rules on asserted emails; read from the provider service parameters */
export interface ProviderEmailPolicy {
  /**
   * Only identities whose email domain is listed may log in (case-insensitive, exact domain match, no wildcard).
   * The email must also be verified and trusted (see trustEmailVerification). An empty list refuses everyone.
   * Undefined means all domains.
   */
  allowedEmailDomains?: string[];
  /**
   * Whether the provider's emailVerified claim is believed: true (default) = all domains, false = never,
   * string[] = only these domains.
   */
  trustEmailVerification?: boolean | string[];
}

/**
 * Return the domain of an email
 * @param email - an email address
 * @returns the lower-cased ASCII (IDNA) domain, undefined when the value is not exactly one email address
 */
export function emailDomain(email: string): string | undefined {
  return parseEmailAddress(email)?.domain;
}

/**
 * Apply a provider email policy to a resolved identity without mutating it
 * @param identity - identity asserted by the provider
 * @param policy - the provider policy, if any
 * @returns the identity to use (a copy with the email normalised, and emailVerified forced to false when the claim
 * is not trusted). A value that is not exactly one email address is dropped: the provider identifies the user by
 * `providerUid`, the email is only an attribute
 * @throws EmailDomainNotAllowed when the email is missing or its domain is not allowed
 */
export function applyEmailPolicy(
  identity: ResolvedIdentity,
  policy: ProviderEmailPolicy | undefined
): ResolvedIdentity {
  let out = identity;
  if (identity?.email) {
    const email = parseEmailAddress(identity.email)?.address;
    if (email === undefined) {
      out = { ...identity, email, emailVerified: false };
    } else if (email !== identity.email) {
      out = { ...identity, email };
    }
  }
  if (!policy) return out;
  const domain = out.email ? emailDomain(out.email) : undefined;
  const norm = (list: string[]) => list.map(d => emailDomain(`x@${d.trim()}`) ?? d.trim().toLowerCase());
  const trust = policy.trustEmailVerification;
  if (out.emailVerified && trust !== undefined && trust !== true) {
    if (trust === false || !domain || !norm(trust).includes(domain)) {
      out = { ...out, emailVerified: false };
    }
  }
  // The allow-list only admits a present, listed and (still) verified email
  if (
    policy.allowedEmailDomains &&
    (!domain || !out.emailVerified || !norm(policy.allowedEmailDomains).includes(domain))
  ) {
    throw new EmailDomainNotAllowed();
  }
  return out;
}

/**
 * Check whether auth provider
 * @param service - any service
 * @returns true when it implements AuthProvider
 */
export function isAuthProvider(service: any): service is AuthProvider {
  return !!service && typeof service.providerName === "string" && typeof service.getPublicInfo === "function";
}

/**
 * Return the Authentication service
 * @returns the Authentication service
 */
export function useAuthentication(): Authentication {
  return useDynamicService<Authentication>("Authentication");
}
