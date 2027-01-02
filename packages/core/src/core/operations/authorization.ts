import { QueryValidator } from "@webda/ql";
import { Duration } from "@webda/utils";
import type { OperationDefinition } from "../icore.js";
import { OperationContext } from "../../contexts/operationcontext.js";
import { authenticatedSession } from "../../session/session.js";
import { areRolesUnread, refreshSessionRoles } from "../../contexts/sessionroles.js";
import * as WebdaError from "../../errors/errors.js";
import { useInstanceStorage } from "../instancestorage.js";
import { useModel } from "../../application/hooks.js";
import { useService } from "../hooks.js";
import { waitCoreEvent } from "../../events/events.js";
import { runWithContext } from "../../contexts/execution.js";
import { isOperationEnabled } from "../../services/featureflags.js";
import { checkStaticModelPermission, isModelActionAllowed, loadModelForAction } from "../../models/permissions.js";
import { OPERATION_RENEWAL } from "../../session/live.js";
import { MfaRequired, MfaStepUpRequired } from "../../errors/mfa.js";
import { useLog } from "@webda/workout";
import { useOperations } from "./store.js";
import { primaryKeyFieldsOf, splitKeyArguments } from "./subject.js";

/**
 * Parsed `permission` queries, by their text: kept out of the operations, whose keys are the options of their author
 */
const permissionValidators = new Map<string, QueryValidator>();

/**
 * Check if an operation can be executed with the current context
 * Not checking the input use `checkOperation` instead to check everything
 *
 * The system (`useSystem()`, `runAsSystem`) passes the operation `permission` query; the authorizers still apply
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @throws OperationError if operation is unknown
 * @param operation - the operation definition
 * @returns true if operation can be executed
 */
export function checkOperationPermission(
  context: OperationContext,
  operationId: string,
  operation: OperationDefinition = useOperations()[operationId]
): boolean {
  if (!operation) {
    throw new WebdaError.NotFound(`${operationId} Unknown`);
  }
  if (context.isGlobalContext()) {
    return true;
  }
  if (operation.permission) {
    let validator = permissionValidators.get(operation.permission);
    if (!validator) {
      validator = new QueryValidator(operation.permission);
      permissionValidators.set(operation.permission, validator);
    }
    return validator.eval(authenticatedSession(context.getSession()));
  }
  return true;
}

/**
 * Check the second factor freshness an operation requires with `maxMfaAge`
 *
 * Synchronous and without I/O: it only reads the session, so every transport and {@link canCallOperation} listing
 * apply it alike. `maxMfaAge` also makes MFA mandatory.
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param operation - the operation definition
 * @throws WebdaError.Unauthorized when the session is anonymous or its second factor is pending
 * @throws MfaRequired when the user has no second factor
 * @throws MfaStepUpRequired when the second factor was verified more than `maxMfaAge` ago
 */
export function checkOperationMfa(
  context: OperationContext,
  operationId: string,
  operation: OperationDefinition & { maxMfaAgeSeconds?: number } = useOperations()[operationId]
): void {
  if (!operation) {
    throw new WebdaError.NotFound(`${operationId} Unknown`);
  }
  // The system has no session to verify
  if (operation.maxMfaAge === undefined || context.isGlobalContext()) {
    return;
  }
  operation.maxMfaAgeSeconds ??= new Duration(operation.maxMfaAge).toSeconds();
  const session = context.getSession();
  if (!session?.isLogged()) {
    throw new WebdaError.Unauthorized(`${operationId} requires a login with a second factor`);
  }
  if (session.mfa !== "verified") {
    throw new MfaRequired(`${operationId} requires a second factor`);
  }
  // Sessions verified before mfaAt existed have an infinite age: never fresh
  if (session.mfaAge() > operation.maxMfaAgeSeconds * 1000) {
    throw new MfaStepUpRequired(operation.maxMfaAgeSeconds);
  }
}

/**
 * An awaited check run on every operation call, before `Webda.BeforeOperation`
 *
 * It is asked twice when the operation has an input, so nothing is read from a caller who can be refused without it:
 * first in probe mode, before the input is read, then with the validated input. An authorizer that never looks at the
 * input sets `needsInput` to `false`: it is asked once, before the input is read, with `probe: false`. Reading
 * `options.input` then throws, which refuses the call: a wrong declaration never allows one.
 *
 * Return `true` to allow; anything else refuses (the reason is logged, never sent to the client). Throwing a
 * `WebdaError.HttpError` propagates it; any other error is a refusal.
 *
 * In probe mode (`probe: true`, `input` undefined) the question is "could the caller call the operation with some
 * input?", used to list operations and to refuse a call early: answer `true` when it depends on the input, and do not
 * count the call.
 *
 * An operation that consumes a stream is checked once, before its first message is read, with `probe: false` and
 * `input` undefined: its messages are not submitted to the authorizers.
 *
 * `renewal: true` asks again for a call already authorized and still delivering (a GraphQL subscription), with the
 * input it was authorized with: refuse a caller who lost the right, but do not count a new call, and do not trust what
 * was cached on the context when it was authorized.
 */
export type OperationAuthorizer = ((
  context: OperationContext,
  operationId: string,
  operation: OperationDefinition,
  options: { input?: any; probe: boolean; renewal?: boolean }
) => Promise<true | string | false>) & {
  /**
   * Whether the decision can depend on the input: `false` to be asked once, before the input is read
   *
   * @default true
   */
  needsInput?: boolean;
};

/**
 * The part of the authorizers to ask: `access` for all that can be decided before the input is read, `input` for what is
 * left once it is validated, both when undefined
 */
export type AuthorizationStep = "access" | "input";

/**
 * Return the authorizers of the current instance
 * @returns the authorizers of the current instance
 */
function useAuthorizers(): Set<OperationAuthorizer> {
  const storage = useInstanceStorage();
  storage.operationAuthorizers ??= new Set();
  return storage.operationAuthorizers as Set<OperationAuthorizer>;
}

/**
 * How an operation authorizer is asked
 */
export type OperationAuthorizerOptions = {
  /**
   * Whether the decision can depend on the input: `false` to be asked once, before the input is read
   *
   * @default true
   */
  needsInput?: boolean;
};

/**
 * Register an operation authorizer
 *
 * The options are kept on the function, where `needsInput` can also be set directly: the last registration decides.
 * @param fn - the authorizer
 * @param options - how it is asked
 */
export function registerOperationAuthorizer(fn: OperationAuthorizer, options?: OperationAuthorizerOptions): void {
  if (options?.needsInput !== undefined) {
    fn.needsInput = options.needsInput;
  }
  useAuthorizers().add(fn);
}

/**
 * Unregister an operation authorizer
 * @param fn - the authorizer
 */
export function unregisterOperationAuthorizer(fn: OperationAuthorizer): void {
  useAuthorizers().delete(fn);
}

/**
 * List operation authorizers
 * @returns the registered operation authorizers
 */
export function listOperationAuthorizers(): OperationAuthorizer[] {
  return [...useAuthorizers()];
}

/**
 * What to hand to an authorizer
 * @param authorizer - the authorizer
 * @param options - the input and probe mode of the call
 * @param options.input - the operation input
 * @param options.probe - true to ask whether some input could be allowed
 * @param options.renewal - true to ask again for a call still delivering
 * @param step - the authorizers to ask, all of them by default
 * @returns its options, undefined when the authorizer is not asked at this step
 */
export function getAuthorizerOptions(
  authorizer: OperationAuthorizer,
  options: { input?: any; probe: boolean; renewal?: boolean },
  step?: AuthorizationStep
): { input?: any; probe: boolean; renewal?: boolean } | undefined {
  if (authorizer.needsInput !== false) {
    return step === "access" ? { input: undefined, probe: true } : options;
  }
  if (step === "input") return undefined;
  return {
    ...(options.renewal ? { renewal: true } : {}),
    probe: step === undefined && options.probe,
    /**
     * Refuse to give the input
     */
    get input(): any {
      throw new Error("An authorizer with `needsInput: false` cannot read the input");
    }
  };
}

/**
 * Run every authorizer; the first refusal wins
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param operation - the operation definition
 * @param options - input and probe mode
 * @param options.input - the operation input
 * @param options.probe - true to ask whether some input could be allowed
 * @param options.renewal - true to ask again for a call still delivering
 * @param step - the authorizers to ask, all of them by default
 * @returns true when every authorizer allows, otherwise the refusal reason
 * @throws WebdaError.HttpError thrown by an authorizer
 */
export async function runAuthorizers(
  context: OperationContext,
  operationId: string,
  operation: OperationDefinition,
  options: { input?: any; probe: boolean; renewal?: boolean },
  step?: AuthorizationStep
): Promise<true | string> {
  for (const authorizer of useAuthorizers()) {
    const authorizerOptions = getAuthorizerOptions(authorizer, options, step);
    if (!authorizerOptions) continue;
    let allowed: true | string | false;
    try {
      allowed = await authorizer(context, operationId, operation, authorizerOptions);
    } catch (err) {
      if (WebdaError.isHttpError(err)) {
        throw err;
      }
      useLog("WARN", `Operation authorizer failed on ${operationId}`, err);
      const message = err && typeof err === "object" && "message" in err ? err.message : undefined;
      return typeof message === "string" ? message : "authorizer error";
    }
    if (allowed !== true) {
      return typeof allowed === "string" ? allowed : "refused";
    }
  }
  return true;
}

/**
 * Probe whether the context may call an operation, telling an authorizer refusal from a denial
 *
 * Never throws. Without `options` the authorizers are asked in probe mode ("could the caller call it with some
 * input?"), for listings. With `options`, they decide on `options.input` exactly. To check a call whose input is read
 * and validated here, ask the `access` step before reading it, then the `input` step with it.
 *
 * @param context - the execution context holding the session
 * @param operationId - the operation identifier
 * @param options - the operation input for an exact check
 * @param options.input - the operation input
 * @param options.step - the part of the authorizers to ask, all of them by default
 * @returns false when the operation is unknown, the permission check fails or an error occurs; otherwise the
 * authorizers result: true if allowed, or the refusal reason (`"insufficient_scope"` for a token scope refusal)
 */
export async function probeOperation(
  context: OperationContext,
  operationId: string,
  options?: { input?: any; step?: AuthorizationStep }
): Promise<true | string | false> {
  return (await askOperation(context, operationId, options)).answer;
}

/**
 * Check a call like {@link probeOperation} with `options`, and tell why it is refused
 *
 * For a transport that answers a call itself and reports the refusal of the operation: a caller that is banned (429)
 * is not told that it lacks a permission.
 * @param context - the execution context holding the session
 * @param operationId - the operation identifier
 * @param options - the check to run
 * @param options.input - the operation input
 * @param options.step - the part of the authorizers to ask, all of them by default
 * @returns undefined when the caller may call the operation, otherwise the error a call of it throws: `NotFound` for
 * an operation that does not exist or that a feature flag turns off (not reported: see `isOperationCallEnabled`), the
 * one of the second factor, the `HttpError` an authorizer threw, or `Forbidden`
 */
export async function getOperationRefusal(
  context: OperationContext,
  operationId: string,
  options: { input?: any; step?: AuthorizationStep }
): Promise<Error | undefined> {
  const { answer, error, unknown } = await askOperation(context, operationId, options);
  if (answer === true) return undefined;
  if (unknown) return new WebdaError.NotFound(`${operationId} Unknown`);
  return WebdaError.isHttpError(error) ? error : new WebdaError.Forbidden(`${operationId} PermissionDenied`);
}

/**
 * Ask whether the context may call an operation, see {@link probeOperation}
 * @param context - the execution context holding the session
 * @param operationId - the operation identifier
 * @param options - the operation input for an exact check
 * @param options.input - the operation input
 * @param options.step - the part of the authorizers to ask, all of them by default
 * @returns the answer of {@link probeOperation}, what was thrown when the answer is a refusal, and whether the
 * operation is unknown to the caller: it does not exist, or a feature flag turns it off
 */
async function askOperation(
  context: OperationContext,
  operationId: string,
  options?: { input?: any; step?: AuthorizationStep }
): Promise<{ answer: true | string | false; error?: Error; unknown?: boolean }> {
  const operation = useOperations()[operationId];
  if (!operation) {
    return { answer: false, unknown: true };
  }
  let answer: true | string | false = false;
  // A flag that cannot be read turns the operation off
  if (!(await isOperationEnabled(context, operationId, operation).catch(() => false))) {
    return { answer: false, unknown: true };
  }
  let error: Error | undefined;
  try {
    await refreshSessionRoles(context);
    if (checkOperationPermission(context, operationId, operation)) {
      checkOperationMfa(context, operationId, operation);
      answer = await runAuthorizers(
        context,
        operationId,
        operation,
        { input: options?.input, probe: options === undefined },
        options?.step
      );
    }
  } catch (err) {
    error = err as Error;
  }
  // A listing refuses nobody
  if (options && answer !== true) {
    await waitCoreEvent("Webda.OperationRefused", { context, operationId, error });
  }
  return { answer, error };
}

/**
 * Check whether the context is allowed to call an operation: the session `permission`, MFA freshness then the authorizers
 *
 * Unlike {@link checkOperation}, this never throws: unknown operations, refusals and errors return false.
 * See {@link probeOperation} to tell the refusal reasons apart.
 *
 * @param context - the execution context holding the session
 * @param operationId - the operation identifier
 * @param options - the operation input for an exact check
 * @param options.input - the operation input
 * @param options.step - the part of the authorizers to ask, all of them by default
 * @returns true if the operation exists and is allowed
 */
export async function canCallOperation(
  context: OperationContext,
  operationId: string,
  options?: { input?: any; step?: AuthorizationStep }
): Promise<boolean> {
  return (await probeOperation(context, operationId, options)) === true;
}

/**
 * Refuse the call when an authorizer did
 * @param operationId - the operation identifier
 * @param authorized - the answer of the authorizers
 * @throws Forbidden when they refused
 */
export function assertAuthorized(operationId: string, authorized: true | string): void {
  if (authorized !== true) {
    useLog("DEBUG", `Operation ${operationId} refused by an authorizer`, authorized);
    throw new WebdaError.Forbidden(`${operationId} PermissionDenied`);
  }
}

/**
 * Ask the static `canAct` of the model of a class-level operation before the input is read: it only needs the caller
 * and the action
 *
 * It spares the input of a refused caller. The decision is taken when the method is called, where `canAct` also sees
 * what the authorizers and the `Webda.BeforeOperation` listeners put on the context.
 * @param context - the execution context
 * @param operation - the operation definition
 * @throws Forbidden when refused
 */
export async function checkStaticAction(context: OperationContext, operation: OperationDefinition): Promise<void> {
  const { model, action } = operation.context ?? {};
  if (operation.model && !operation.service && operation.static !== false) {
    await checkStaticModelPermission(useModel(operation.model), context, operation.method);
  } else if (operation.method === "modelAction" && action?.global) {
    await checkStaticModelPermission(model, context, action.name);
  }
}

/**
 * Ask again whether the caller of a running stream may call its operation, with the roles it has now
 *
 * The input was accepted when the call started, and so was the second factor: its freshness is not asked again.
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param input - the validated input of the call
 * @param instance - the object the method runs on, undefined when there is none
 * @throws Forbidden when it lost the right
 * @throws Error when its user cannot be read
 */
export async function renewAuthorization(
  context: OperationContext,
  operationId: string,
  input: any,
  instance: any
): Promise<void> {
  const operation = useOperations()[operationId];
  const manager = useService("SessionManager");
  await refreshSessionRoles(context, userId => manager.getRecentUser?.(userId));
  if (areRolesUnread(context.getSession())) {
    throw new Error("Cannot read the roles of the user");
  }
  await renewOperationAccess(context, operationId, { input });
  if (instance === undefined) {
    await checkStaticAction(context, operation);
  } else if (!(await isModelActionAllowed(instance, context, operation.method, useModel(operation.model!)))) {
    throw new WebdaError.Forbidden(`Action ${operation.method} not allowed`);
  }
}

/**
 * Ask again whether the caller of a running stream may call an operation: its `permission` and the authorizers, asked
 * with `renewal: true`
 *
 * For a stream that stands for other operations than the one it answers (a watch of models reads them): register it
 * with {@link addOperationRenewal}, which runs it after the roles of the session were read again.
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param options - what to ask, as when the stream opened
 * @param options.input - the input the operation was authorized with
 * @param options.step - the part of the authorizers to ask, all of them by default
 * @throws Forbidden when the caller lost the right
 * @throws HttpError thrown by an authorizer
 */
export async function renewOperationAccess(
  context: OperationContext,
  operationId: string,
  options: { input?: any; step?: AuthorizationStep } = {}
): Promise<void> {
  const operation = useOperations()[operationId];
  if (!checkOperationPermission(context, operationId, operation)) {
    throw new WebdaError.Forbidden(`${operationId} PermissionDenied`);
  }
  const asked = { input: options.input, probe: false, renewal: true };
  assertAuthorized(operationId, await runAuthorizers(context, operationId, operation, asked, options.step));
}

/**
 * Ask more each time the authorization of the stream a context answers is renewed, after what is already asked
 *
 * Called by the method of a streaming operation before it gives its stream. It lasts as long as the operation the
 * transport called.
 * @param context - the context of the stream
 * @param renew - throws to end the stream with its error
 */
export function addOperationRenewal(context: OperationContext, renew: () => Promise<void>): void {
  const renewal = context.getExtension<() => Promise<void>>(OPERATION_RENEWAL);
  context.setExtension(OPERATION_RENEWAL, async () => {
    await renewal?.();
    await runWithContext(context, renew);
  });
}

/**
 * Ask what the method of an operation asks before it acts, for a dry call that does not execute it: a caller gets
 * the refusal of the real call
 *
 * A service checking its caller inside its methods does the same with `authorizeDryRun(method, args)`.
 * @param context - the execution context
 * @param operation - the operation definition
 * @param args - the arguments of the call
 * @throws the refusal of the real call
 */
export async function authorizeDryRun(
  context: OperationContext,
  operation: OperationDefinition,
  args: any[]
): Promise<void> {
  if (operation.service) {
    await useService(operation.service as any).authorizeDryRun?.(operation.method, args);
  } else {
    const model = useModel(operation.model!);
    if (operation.static === false) {
      const { key } = splitKeyArguments(primaryKeyFieldsOf(model), args);
      await loadModelForAction(model, key, context, operation.method);
    } else {
      await checkStaticModelPermission(model, context, operation.method);
    }
  }
}

/**
 * Run authorization checks, reporting a refusal as `Webda.OperationRefused`
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param checks - the checks, throwing to refuse
 * @throws the error of the checks
 */
export async function authorizeCall(
  context: OperationContext,
  operationId: string,
  checks: () => Promise<void>
): Promise<void> {
  try {
    await checks();
  } catch (err) {
    await waitCoreEvent("Webda.OperationRefused", { context, operationId, error: err as Error });
    throw err;
  }
}
