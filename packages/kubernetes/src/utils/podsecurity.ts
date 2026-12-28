import { type Service, useCore } from "@webda/core";

/**
 * Security context of the containers in the generated manifests, valid for the `restricted` Pod Security Standard
 *
 * The user is a number: Kubernetes cannot check that the name of a user is not root. 1000 is `node` in the Node.js images.
 * The root file system stays writable, as an application can write in a folder that its user owns.
 */
export const CONTAINER_SECURITY_CONTEXT = {
  allowPrivilegeEscalation: false,
  capabilities: { drop: ["ALL"] },
  runAsNonRoot: true,
  runAsUser: 1000,
  runAsGroup: 1000,
  seccompProfile: { type: "RuntimeDefault" }
};

/**
 * The same for a Knative Service: `runAsGroup` needs a feature flag of Knative (`kubernetes.podspec-securitycontext`), the
 * group is the one of the user in the image
 */
export const KNATIVE_SECURITY_CONTEXT = (({ runAsGroup: _, ...context }) => context)(CONTAINER_SECURITY_CONTEXT);

/**
 * Whether the application has services using the Kubernetes API with the token of its pod
 * @param types - the classes of these services
 * @returns true when one of them has no configuration of its own
 */
export function usesPodToken(types: (abstract new (...args: any[]) => Service)[]): boolean {
  return Object.values(useCore().getServices()).some(
    service => types.some(type => service instanceof type) && !(service as any).getParameters().config
  );
}

/** Words of a variable name holding a secret */
const SECRET_NAME =
  /(^|_)(PASS|PASSWORD|PASSWD|PASSPHRASE|SECRET|SECRETS|TOKEN|CREDENTIALS?|APIKEY|((API|ACCESS|PRIVATE|SECRET|ENCRYPTION|SIGNING)_KEY))(_|$)/;
/** Ends of the names giving information about a secret, not its value */
const SECRET_REFERENCE = /_(FILE|PATH|NAME|ID|TTL|URL|TYPE)$/;
/** A user and a password in a URL */
const URL_CREDENTIALS = /:\/\/[^/@\s:]*:[^/@\s]+@/;

/**
 * Whether a variable looks like it holds a secret, from its name or a password in a URL
 * @param name - the variable name
 * @param value - its value
 * @returns true when it does
 */
export function looksLikeSecret(name: string, value: string): boolean {
  if (!value) return false;
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
  return (SECRET_NAME.test(words) && !SECRET_REFERENCE.test(words)) || URL_CREDENTIALS.test(value);
}
