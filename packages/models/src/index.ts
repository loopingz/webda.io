import { registerWebdaPackage } from "@webda/utils";
export * from "./errors.js";
export * from "./model.model.js";
export * from "./relations.js";
export { hydrateLinks, RelationTargets } from "./hydrate.js";
export type { HydrateOptions, HydratePath, LinkedModel, LinkTarget } from "./hydrate.js";
export * from "./polymorphic.js";
export * from "./types.js";
export * from "./repositories/hooks.js";
export * from "./repositories/repository.js";
export * from "./repositories/abstract.js";
export * from "./repositories/memory.js";
export * from "./repositories/event.js";
export * from "./repositories/collect.js";
export * from "./repositories/pagetoken.js";
export * from "./repositories/scanbudget.js";
export * from "./repositories/conflicts.js";
export * from "./repositories/groupedreads.js";
export { SECOND_KEY_PREFIX, secondKeyPrefix } from "./repositories/secondkey.js";
export * from "./storable.js";
export {
  forUpdate,
  saveWhole,
  isForUpdate,
  isLoaded,
  markLoaded,
  rawOf,
  changesOf,
  recordChanges,
  clearChanges,
  behaviorParent
} from "./tracking.js";
export type { BehaviorParent, ModelChanges } from "./tracking.js";
export { applyPatch, applyPath, foldPaths, hasPaths, isUnsafePath, readPatch, splitPatch, writesOn } from "./paths.js";
export type { PatchWrites, PathWrite } from "./paths.js";
export { markChanged, markWritten, saveWhen, withStoredAttributes } from "./protectedwrites.js";
export { decodePrimaryKey, encodePrimaryKey } from "@webda/utils";
export * from "./visibility.js";
export * from "./critical.js";
export { hasAsyncDTO, MAX_CONCURRENT_DTO, modelDTO, toPublicForm, toPublicFormAsync } from "./dto.js";
export * from "./timestamps.js";
export * from "./mock.js";
export * from "./aggregation.js";
export * from "./types-resolver.js";
export * from "./repositories/monitoring.js";
export type { FindOptions, FilterOperators, ModelFilter } from "@webda/ql";

// Refuse a second copy of the package, see registerWebdaPackage
registerWebdaPackage("@webda/models", import.meta.url);
