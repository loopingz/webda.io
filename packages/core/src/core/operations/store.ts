import type { Model } from "@webda/models";
import type { Service } from "../../services/service.js";
import type { OperationDefinition, OperationDefinitionInfo, OperationStreaming } from "../icore.js";
import { useInstanceStorage } from "../instancestorage.js";
import { useApplication } from "../../application/hooks.js";

/**
 * Operation target type definition
 */
export type OperationTarget = Service | Model | typeof Service | typeof Model;

/**
 * Return the registered operations map of the current instance
 * @returns the operations map
 */
export function useOperations(): { [key: string]: OperationDefinitionInfo } {
  const storage = useInstanceStorage();
  storage.operations ??= {};
  return storage.operations;
}

/**
 * JSON Schema keyword listing every parameter of an operation method in order, set when some receive the context
 */
export const ARGUMENTS_KEYWORD = "x-webda-arguments";

/**
 * JSON Schema keyword listing the parameters of an operation method that receive the operation context
 */
export const CONTEXT_KEYWORD = "x-webda-context";

/**
 * JSON Schema keyword the compiler sets on a streamed `.input` or `.output` schema
 */
export const STREAM_SCHEMA_KEYWORD = "x-webda-stream";

/**
 * Streaming mode of an operation
 * @param operation - the operation definition
 * @returns its mode, `none` when unknown
 */
export function getOperationStreaming(operation?: Pick<OperationDefinition, "streaming" | "grpc">): OperationStreaming {
  if (operation?.streaming) return operation.streaming;
  const grpc = operation?.grpc;
  return (typeof grpc === "object" && grpc?.streaming) || "none";
}

/**
 * Check whether it has streamed input
 * @param operation - the operation definition
 * @returns true when the operation reads a stream of input messages
 */
export function hasStreamedInput(operation?: OperationDefinition): boolean {
  const streaming = getOperationStreaming(operation);
  return streaming === "client" || streaming === "bidi";
}

/**
 * Derive the streaming mode at registration: explicit grpc.streaming, else the schema markers and generator flag
 * @param definition - the operation being registered (input/output already resolved)
 * @returns the mode
 */
export function computeStreaming(definition: OperationDefinition): OperationStreaming {
  if (typeof definition.grpc === "object" && definition.grpc?.streaming) return definition.grpc.streaming;
  const marked = (ref: string) =>
    ref !== "void" && (useApplication().getSchema(ref) as any)?.[STREAM_SCHEMA_KEYWORD] === true;
  const input = marked(definition.input);
  const output = marked(definition.output) || definition.generator === true;
  if (input && output) return "bidi";
  if (input) return "client";
  return output ? "server" : "none";
}
