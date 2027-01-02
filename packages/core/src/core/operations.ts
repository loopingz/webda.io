import { Counter } from "prom-client";
import { useLog } from "@webda/workout";
import { OperationContext } from "../contexts/operationcontext.js";
import * as WebdaError from "../errors/errors.js";
import { useApplication, useModel } from "../application/hooks.js";
import { useService } from "./hooks.js";
import { askCoreEvent, emitCoreEvent, waitCoreEvent } from "../events/events.js";
import { runWithContext } from "../contexts/execution.js";
import { runWithDryRunState } from "../contexts/dryrun.js";
import { createOperationScope, runWithOperationScope, type OperationScope } from "../contexts/operationscope.js";
import { toOperationOutputAsync } from "../contexts/output.js";
import { checkStaticModelPermission, loadModelForAction } from "../models/permissions.js";
import { refreshSessionRoles } from "../contexts/sessionroles.js";
import { OPERATION_RENEWAL } from "../session/live.js";
import { listOperationTransactionParticipants, OperationTransaction, useOperationTransaction } from "./transactions.js";
import type { OperationTransactionParticipant } from "./transactions.js";
import { getOperationFeatureFlags, isFeatureEnabled } from "../services/featureflags.js";
import { useMetric } from "../metrics/metrics.js";
import { getOperationStreaming, hasStreamedInput, useOperations } from "./operations/store.js";
import {
  DECLARED_SUBJECT,
  type DryRunResult,
  primaryKeyFieldsOf,
  splitKeyArguments,
  subjectOf
} from "./operations/subject.js";
import {
  checkOperationOutput,
  coerceParametersToSchema,
  describesParameters,
  getOperationInput,
  refuseInvalidQueries,
  refuseUnknownInput,
  resolveArguments,
  validateOperationInput
} from "./operations/input.js";
import {
  isDryRunRequested,
  isReadOnlyOperation,
  maskArguments,
  resolveDryRun,
  useDryRunParameters
} from "./operations/dryrun.js";
import {
  assertAuthorized,
  authorizeCall,
  authorizeDryRun,
  checkOperationMfa,
  checkOperationPermission,
  checkStaticAction,
  renewAuthorization,
  runAuthorizers
} from "./operations/authorization.js";

export {
  ARGUMENTS_KEYWORD,
  CONTEXT_KEYWORD,
  STREAM_SCHEMA_KEYWORD,
  getOperationStreaming
} from "./operations/store.js";
export {
  type OperationSubject,
  type DryRunResult,
  serializeSubjectKey,
  parseSubjectKey,
  modelKeyInput,
  splitKeyArguments,
  setOperationSubject,
  resolveOperationSubject
} from "./operations/subject.js";
export {
  QUERY_KEYWORD,
  validateOperationInput,
  parseOperationQuery,
  readOperationBody,
  checkInputRead,
  resolveArguments
} from "./operations/input.js";
export {
  matchesOperationPattern,
  matchesAnyPattern,
  isReadOnlyOperation,
  resolveDryRun,
  maskValue,
  maskArguments
} from "./operations/dryrun.js";
export {
  type OperationAuthorizer,
  type AuthorizationStep,
  type OperationAuthorizerOptions,
  checkOperationPermission,
  checkOperationMfa,
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  listOperationAuthorizers,
  getAuthorizerOptions,
  probeOperation,
  getOperationRefusal,
  canCallOperation,
  renewOperationAccess,
  addOperationRenewal
} from "./operations/authorization.js";
export {
  listOperations,
  listFullOperations,
  declaresParameters,
  reportMissingInputSchema,
  registerOperation,
  Operation
} from "./operations/registry.js";

/**
 * Check if an operation can be executed with the current context.
 *
 * The caller is authorized first: whatever refuses it without the input answers before the input is read.
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param prepareInput - called once the caller is authorized, before the input is read
 */
async function checkOperation(context: OperationContext, operationId: string, prepareInput?: () => Promise<void>) {
  context.setExtension("operationResolvedInput", undefined);
  const operations = useOperations();
  const operation = operations[operationId];
  if (!operation) {
    throw new WebdaError.NotFound(`${operationId} Unknown`);
  }
  const flags = getOperationFeatureFlags(operationId, operation);
  if (flags.length > 0) {
    for (const flag of flags) {
      const enabled = await isFeatureEnabled(flag, { context, operationId });
      if (!enabled) {
        context.setExtension("operationDisabled", true);
        emitCoreEvent("Webda.OperationDisabled", { context, operationId, flag });
        try {
          useMetric<Counter>(Counter, {
            name: "operation_disabled_total",
            help: "Total number of disabled operation calls",
            labelNames: ["operation", "flag"]
          })?.inc?.({ operation: operationId, flag });
        } catch {
          // Metrics optional / not initialized
        }
        throw new WebdaError.NotFound(`${operationId} Unknown`);
      }
    }
  }
  await refreshSessionRoles(context);
  const streamed = hasStreamedInput(operation);
  const hasInput = !streamed && operation.input && operation.input !== "void";
  // Without an input to validate, everything is decided here
  const step = hasInput ? "access" : undefined;
  const exact = { input: undefined, probe: false };
  await authorizeCall(context, operationId, async () => {
    if (!checkOperationPermission(context, operationId, operation)) {
      throw new WebdaError.Forbidden(`${operationId} PermissionDenied`);
    }
    checkOperationMfa(context, operationId, operation);
    assertAuthorized(operationId, await runAuthorizers(context, operationId, operation, exact, step));
    await checkStaticAction(context, operation);
  });
  await prepareInput?.();
  if (streamed) {
    if (!context.getExtension("operationInputStream")) {
      throw new WebdaError.BadRequest(`${operationId} expects a stream of messages (gRPC stream or WebSocket)`);
    }
    // Each message is sanitized and validated as the operation reads it (resolveArguments): the authorizers decided without input
  } else if (hasInput) {
    // Validate the merged (path params + request body) against the input schema.
    // Path params (e.g., {uuid}, {hash}) are provided via context.getParameters()
    // and must be merged with the body before validation because schemas like
    // uuidRequest and binaryHashRequest declare them as required properties.
    const { merged, params, body } = await getOperationInput(context, operationId);
    // Coerce string path/query params (e.g. `"0"`) to the type the
    // schema declares before validation runs, so AJV doesn't reject
    // `index: "0"` against `{ type: "number" }`. Mutates `merged` in
    // place so `resolveArguments` sees the typed value too.
    const app = useApplication();
    const inputSchema = app.getSchema(operations[operationId].input);
    coerceParametersToSchema(inputSchema, merged, params, body, operations[operationId]);
    validateOperationInput(operationId, operations[operationId].input, merged);
    refuseUnknownInput(operation, inputSchema, body);
    refuseInvalidQueries(inputSchema, merged);
    context.setExtension("operationResolvedInput", merged);
    const options = { input: merged, probe: false };
    await authorizeCall(context, operationId, async () =>
      assertAuthorized(operationId, await runAuthorizers(context, operationId, operation, options, "input"))
    );
  }
}

/**
 * Options of {@link callOperation}
 */
export type CallOperationOptions = {
  /**
   * Called once the caller is authorized and before the input is read, for a transport that has to read or complete the
   * input: nothing of the request is parsed for a caller that is refused
   */
  prepareInput?: () => Promise<void>;
  /**
   * Receives what the method returned, as it returned it, in place of the context: nothing is written. For a transport
   * that builds its answer from the objects themselves and gives them their public form on its own (GraphQL resolves
   * the fields of a model on the object). A streamed result is still written chunk by chunk
   *
   * A call that a dry run skips hands its `DryRunResult` in place of a result: `info.dryRun` tells, for a caller that
   * would take it for what the method returns
   */
  takeResult?: (result: unknown, info: { dryRun: boolean }) => void;
  /**
   * For an operation called by another one on the context of its caller: write its result on that context, as the
   * answer of the caller. Without it such a call writes nothing: what the method returned (or the report of a dry call)
   * goes to `takeResult`, and the caller answers for itself
   */
  writeResult?: boolean;
};

/**
 * Call an operation within the framework
 *
 * All of it runs in the context of the operation: `useContext()` is the caller in the checks, the listeners and the
 * method, whatever the transport. The result is written in its public form ({@link toOperationOutputAsync}).
 * When transaction participants are registered (see {@link registerOperationTransactionParticipant}), the outermost
 * operation runs in a transaction: begun after the checks and before `Webda.BeforeOperation`, committed once the
 * method resolved (a streamed result fully written) and before `Webda.OperationSuccess`, rolled back before
 * `Webda.OperationFailure`. Nested operations join it.
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param options - what the transport does along the call
 * @returns once the operation finished
 */
export async function callOperation(
  context: OperationContext,
  operationId: string,
  options: CallOperationOptions = {}
): Promise<void> {
  const participants = listOperationTransactionParticipants();
  // A nested operation joins the transaction of the outermost one
  const transaction =
    participants.length > 0 && !useOperationTransaction() ? new OperationTransaction(context) : undefined;
  // Dry for this call and the ones it makes, under any context, not for what the caller does next
  const dry = resolveDryRun(context, operationId);
  const state = { dry, context, declined: !dry && isDryRunRequested(context, useDryRunParameters()) };
  // What the call sets on its context is its own: operations called at the same time on one context do not share it
  const scope = createOperationScope(context, operationId);
  return runWithContext(context, () =>
    runWithOperationScope(scope, () =>
      runWithDryRunState(state, () =>
        transaction
          ? transaction.run(() =>
              executeOperation(context, operationId, options, dry, scope, transaction, participants)
            )
          : executeOperation(context, operationId, options, dry, scope)
      )
    )
  );
}

/**
 * The pairs of operations already reported by {@link reportUnusedResult}
 */
const reportedUnusedResults = new Set<string>();

/**
 * Report an operation that answered nothing while an operation it called on its context returned a result that went
 * nowhere: before `writeResult` that result was the answer of the request
 * @param operationId - the operation its transport called
 * @param nested - the operation it called
 */
function reportUnusedResult(operationId: string, nested: string): void {
  const pair = `${operationId} ${nested}`;
  if (reportedUnusedResults.has(pair)) return;
  reportedUnusedResults.add(pair);
  useLog(
    "WARN",
    `Operation ${operationId} answers nothing and drops the result of ${nested}, called on its context: ` +
      `pass { writeResult: true } to callOperation for ${nested} to answer, or takeResult to read its result`
  );
}

/**
 * Run an operation, within its context: checks, events, method call and result writing
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param options - what the transport does along the call
 * @param isDry - whether the call runs in dry mode
 * @param scope - the scope of the call
 * @param transaction - the transaction to drive, undefined when the operation does not own one
 * @param participants - the participants to enlist in the transaction
 */
async function executeOperation(
  context: OperationContext,
  operationId: string,
  options: CallOperationOptions,
  isDry: boolean,
  scope: OperationScope,
  transaction?: OperationTransaction,
  participants: OperationTransactionParticipant[] = []
): Promise<void> {
  const operations = useOperations();
  useLog("DEBUG", "Call operation", operationId);
  let callArgs: any[] = [];
  let resolvedArgs: unknown[] | undefined;
  let maskedArgs: unknown[] | undefined;
  // Masked when a listener reads them: most calls have none that does
  const masked = () =>
    (maskedArgs ??=
      resolvedArgs && maskArguments(resolvedArgs, operations[operationId]?.context?.model, operations[operationId]));
  const withArguments = <E extends object>(event: E): E & { arguments?: unknown[] } =>
    Object.defineProperty(event, "arguments", { get: masked, enumerable: true });
  let result: any;
  let instance: any;
  const started = performance.now();
  const duration = () => Math.round(performance.now() - started);
  // The one of the outermost operation: a transport watches the call it started
  let renewed = false;
  // What was declared before the call is not the subject of this operation; it is back after
  const callerSubject = context.getExtension(DECLARED_SUBJECT);
  context.setExtension(DECLARED_SUBJECT, undefined);

  const depth = scope.depth;
  // The body of the context is the answer of the operation its transport called: an operation called by that one
  // gives its result to its caller
  const answers = depth === 0 || options.writeResult === true;

  // The header tells how the call of the transport ran: an operation it calls on its context does not answer for it
  if (isDry && depth === 0) {
    try {
      context.setHeader?.("X-Webda-Dry-Run", "true");
    } catch {
      // Stream or context does not support setHeader
    }
  }

  try {
    context.setExtension("operation", operationId);
    await checkOperation(context, operationId, options.prepareInput);
    context.setExtension("operationContext", operations[operationId].context || {});
    // One for the context: the stream of a transport is the one of the operation it called, and the operations that
    // one calls run under its renewal
    if (!context.getExtension(OPERATION_RENEWAL)) {
      const input = context.getExtension("operationResolvedInput");
      renewed = true;
      context.setExtension(OPERATION_RENEWAL, () =>
        runWithContext(context, () => renewAuthorization(context, operationId, input, instance))
      );
    }
    if (transaction) {
      transaction.operation = operations[operationId];
      for (const participant of participants) {
        await transaction.enlist(participant);
      }
    }
    await askCoreEvent("Webda.BeforeOperation", { context, operationId, dryRun: isDry || undefined });

    // Resolve arguments from context using the operation's input schema
    const args = await resolveArguments(context, operations[operationId]);

    // Without an input schema describing the parameters, pass the context for backward compatibility with
    // methods that still use the context-based calling convention. A method whose schema lists no parameter is
    // called without arguments, so a cache keyed on its arguments can hit
    callArgs = args.length > 0 || describesParameters(operations[operationId]) ? args : [context];
    resolvedArgs = args;

    const opDef = operations[operationId];
    const dryRunMode = opDef.dryRun ?? (isReadOnlyOperation(operationId, opDef) ? "execute" : "skip");

    if (isDry && dryRunMode === "skip") {
      await authorizeDryRun(context, opDef, callArgs);
      const dryArgs = masked()!;
      useLog("INFO", `DRY RUN ${operationId}`, ...dryArgs);
      const subject = subjectOf(context, operationId, callArgs);
      await emitCoreEvent("Webda.OperationDryRun", {
        context,
        operationId,
        arguments: dryArgs,
        subject
      });
      const dryResult: DryRunResult = {
        dryRun: true,
        operationId,
        arguments: dryArgs,
        ...(subject ? { subject } : {})
      };
      const streaming = getOperationStreaming(opDef);
      if (options.takeResult) {
        options.takeResult(dryResult, { dryRun: true });
      } else if (!answers) {
        noteUnusedResult(scope);
      } else {
        if (streaming === "server" || streaming === "bidi" || opDef.generator) {
          context.setExtension("operationStreaming", true);
        }
        context.write(dryResult);
      }
      // Nothing was written, the transaction still has to end: commit it like a normal call
      await transaction?.commit();
      await waitCoreEvent(
        "Webda.OperationSuccess",
        withArguments({
          context,
          operationId,
          duration: duration(),
          subject,
          dryRun: true
        })
      );
      return;
    }

    // Call the method with resolved arguments
    if (opDef.service) {
      result = await useService(opDef.service as any)[opDef.method](...callArgs);
    } else if (opDef.model) {
      const modelClass = useModel(opDef.model);
      const method = opDef.method;
      if (opDef.static === false) {
        // Instance method — load the model instance as the caller (a missing object and an object the caller may
        // not read answer the same NotFound; a refused method is Forbidden) and call the method on it
        // The leading arguments are the primary key, one per key field
        const { key, rest } = splitKeyArguments(primaryKeyFieldsOf(modelClass), callArgs);
        instance = await loadModelForAction(modelClass, key, context, method);
        result = await instance[method](...rest);
      } else {
        // Static/class method — the model's static canAct is asked without object
        await checkStaticModelPermission(modelClass, context, method);
        result = await (modelClass as unknown as Record<string, (...args: any[]) => any>)[method](...callArgs);
      }
    } else {
      throw new Error(`${operationId} NoServiceOrModel`);
    }

    // Handle return value — only write if the method hasn't already
    // written to the context (avoid duplicating the response body when
    // both the method and callOperation try to write the same value).
    if (result !== undefined && result !== null) {
      if (typeof result[Symbol.asyncIterator] === "function") {
        if (!answers) {
          throw new Error(
            `${operationId} streams its result: call it with its own context, or with the writeResult option`
          );
        }
        // AsyncGenerator — stream each yielded value; flag it so contexts
        // (e.g. MCP) can tell streamed chunks from a single written result.
        // The generator body runs during iteration: wait whenever the client cannot take more (backpressure)
        context.setExtension("operationStreaming", true);
        for await (const chunk of result) {
          if (context.write(await toOperationOutputAsync(chunk)) === false) await context.drained();
        }
      } else if (options.takeResult) {
        options.takeResult(result, { dryRun: false });
      } else if (answers && context.getOutput() === undefined) {
        // Normal return — write to context only if nothing written yet, built as the caller (a DTO may depend on it)
        const output = await toOperationOutputAsync(result);
        checkOperationOutput(operationId, opDef, output);
        context.write(output);
      } else if (!answers) {
        noteUnusedResult(scope);
      }
    }
    if (depth === 0 && scope.unusedResult && (result ?? undefined) === undefined && context.getOutput() === undefined) {
      reportUnusedResult(operationId, scope.unusedResult);
    }

    // Commit before the success listeners run: they only ever see committed data
    await transaction?.commit();

    await waitCoreEvent(
      "Webda.OperationSuccess",
      withArguments({
        context,
        operationId,
        duration: duration(),
        subject: subjectOf(context, operationId, callArgs, result),
        dryRun: isDry || undefined
      })
    );
  } catch (err) {
    // Roll back before the failure listeners run; a rollback error is logged and never hides the original error
    await transaction?.rollback(err);
    if (!context.getExtension("operationDisabled")) {
      await waitCoreEvent(
        "Webda.OperationFailure",
        withArguments({
          context,
          operationId,
          error: err as Error,
          duration: duration(),
          subject: subjectOf(context, operationId, callArgs),
          dryRun: isDry || undefined
        })
      );
    }
    throw err;
  } finally {
    if (renewed) {
      context.setExtension(OPERATION_RENEWAL, undefined);
    }
    context.setExtension("operationDisabled", undefined);
    // Left to the operation its transport called: one it calls does not clear what it keeps there
    if (depth === 0) context.setExtension("event", undefined);
    context.setExtension(DECLARED_SUBJECT, callerSubject);
  }
}

/**
 * Remember, for the operation its transport called, that the result of an operation called on its context went
 * nowhere
 * @param scope - the scope of the operation whose result is dropped
 */
function noteUnusedResult(scope: OperationScope): void {
  let root = scope;
  // An operation called on another context can stand between the two
  while (root.depth > 0 || root.context !== scope.context) {
    root = root.parent!;
  }
  root.unusedResult ??= scope.operationId;
}
