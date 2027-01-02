import { registerWebdaPackage } from "@webda/utils";
export * from "./metrics/metrics.js";
import * as WebdaError from "./errors/errors.js";
export { WebdaError };
export * from "./loggers/file.service.js";
export * from "./loggers/logger.js";
export * from "./loggers/ilogger.js";
export * from "./loggers/memory.service.js";
export * from "./loggers/params.js";
export * from "./loggers/hooks.js";
export * from "./loggers/console.service.js";
export * from "./contexts/operationcontext.js";
export * from "./contexts/sanitize.js";
export * from "./contexts/markdownbudget.js";
export * from "./contexts/sessionroles.js";
export * from "./contexts/clock.js";
export * from "./contexts/inputlimit.js";
export * from "./contexts/simplecontext.js";
export * from "./contexts/icontext.js";
export * from "./contexts/execution.js";
export * from "./contexts/scanbudget.js";
export * from "./contexts/querybudget.js";
export * from "./contexts/dryrun.js";
export * from "./contexts/webcontext.js";
export * from "./contexts/httpcontext.js";
export * from "./contexts/clientcertificate.js";
export * from "./contexts/streamingcontext.js";
export * from "./contexts/websocketcontext.js";
export * from "./contexts/globalcontext.js";
export * from "./contexts/globaloperationcontext.js";
export * from "./core/icore.js";
export * from "./core/instancestorage.js";
export * from "./core/operations.js";
export * from "./core/operationrules.js";
export * from "./core/transactions.js";
export * from "./core/asyncqueue.js";
export * from "./core/core.js";
export * from "./core/hooks.js";
export * from "./cache/cache.js";
export * from "./stores/memory.service.js";
export {
  markChanged,
  markWritten,
  saveWhen,
  withStoredAttributes,
  UuidModel,
  MemoryRepository,
  EventRepository,
  useRepository,
  registerRepository,
  ModelTypeResolver,
  getTypeResolver,
  setTypeResolver,
  useTypeResolver,
  resolveStoredType,
  acceptedTypes,
  belongsToModel,
  ModelNotFoundError,
  ReservedKeyError,
  UnknownStoredTypeError,
  SECOND_KEY_PREFIX,
  secondKeyPrefix,
  InvalidKeyError,
  NotANumberError,
  MAX_KEY_LENGTH,
  applyPatch,
  applyPath,
  foldPaths,
  hasPaths,
  readPatch,
  splitPatch,
  writesOn,
  behaviorParent,
  changesOf,
  forUpdate,
  isForUpdate,
  rawOf,
  saveWhole,
  settable
} from "@webda/models";
export type {
  AnyPathPatch,
  BehaviorParent,
  SettableValue,
  PatchWrites,
  PathPatch,
  PathWrite,
  ReadOnly,
  CountOptions,
  CountResult,
  ModelClass,
  Repository,
  TypeResolution,
  TypeResolutionStatus
} from "@webda/models";
export * from "./stores/store.js";
export * from "./stores/keyspace-check.js";
export * from "./stores/migration.js";
export * from "./stores/migrationstore.service.js";
export * from "./stores/capability.js";
export * from "./utils/abstractdeployer.js";
export * from "./models/simpleuser.model.js";
export * from "./models/ident.model.js";
export * from "./models/aclmodel.js";
export * from "./models/permissions.js";
export * from "./models/visibility.js";
export * from "./contexts/output.js";
export * from "./models/polymorphic.js";
export { ModelLinksAny, ModelAnyRef, modelLinkIdentity, sameModelLink } from "@webda/models";
export {
  DEFAULT_SCAN_LIMITS,
  scanBudget,
  collect,
  DEFAULT_CONFLICT_RETRY,
  retryOnConflict,
  type ConflictRetryOptions,
  InvalidPageTokenError,
  keyOrderPaging,
  keyToken,
  readPageToken,
  ScanBudget,
  ScanLimitError,
  setScanLimits,
  type ScanLimits
} from "@webda/models";
export type { ModelLinkData, ModelAnyRefWithData, PolymorphicKey } from "@webda/models";
export {
  ASSIGN_ALL,
  assignAll,
  carryCritical,
  copyCritical,
  criticalAttributes,
  defineCritical,
  spreadAll,
  withStoredForm
} from "@webda/models";
export * from "./models/registry.model.js";
export * from "./models/user.model.js";
export * from "./models/password.model.js";
export * from "./models/encrypted.model.js";
export * from "./models/sealed.model.js";
export * from "./models/mfa.model.js";
export * from "./models/userkeys.model.js";
export * from "./utils/totp.js";
export * from "./utils/throttle.js";
export * from "./utils/email.js";
export * from "./errors/excerpt.js";
export * from "./errors/mfa.js";
export * from "./errors/sealed.js";
export * from "./models/coremodel.model.js";
export * from "./models/ownermodel.model.js";
export * from "./models/rolemodel.model.js";
export * from "./models/decorator.js";
export * from "./models/restrict.js";
export * from "./schemas/hooks.js";
export * from "./schemas/validationbudget.js";
export * from "./queues/queueservice.js";
export * from "./queues/pubsubservice.js";
export * from "./queues/memoryqueue.service.js";
export * from "./application/unpackedapplication.js";
export * from "./application/application.js";
export * from "./application/hooks.js";
export * from "./application/runner.js";
export * from "./application/deployment.js";
export * from "./application/model-types.js";
export * from "./deployers/deployer.js";
export * from "./deployers/git.js";
export * from "./deployers/packager.js";
export * from "./deployers/zip.js";
export * from "./deployers/packager.service.js";
export * from "./events/asynceventemitter.js";
export * from "./events/events.js";
export * from "./services/abstractmailer.js";
export * from "./services/requesttracer.js";
export * from "./services/subnetchecker.js";
export * from "./services/forwarded.js";
export * from "./services/gateway.js";
export * from "./configurations/kubernetesconfiguration.service.js";
export * from "./services/iauthentication.js";
export * from "./services/domainservice.service.js";
export * from "./services/imailer.js";
export * from "./services/ismssender.js";
export * from "./services/debugsmssender.service.js";
export * from "./services/debugsender.js";
export * from "./services/notificationservice.service.js";
export { InsufficientScope, scopeAuthorizer } from "./services/scopeauthorizer.js";
export * from "./services/protectedresources.js";
export * from "./services/cloudbinary.js";
export * from "./services/prometheus.service.js";
export * from "./services/resource.service.js";
export * from "./services/mapper.service.js";
export * from "./services/relationintegrity.service.js";
export * from "./services/cryptoservice.service.js";
export * from "./services/secretscheck.js";
export * from "./services/pki.encrypter.js";
export * from "./services/token.service.js";
export * from "./models/refreshtoken.model.js";
export * from "./models/revokedaccess.model.js";
export * from "./services/serviceparameters.js";
export * from "./services/cron.service.js";
export * from "./services/requestprofiler.service.js";
export * from "./services/command.js";
export * from "./services/servicecommands.js";
export * from "./services/icryptoservice.js";
export * from "./configurations/fileconfiguration.service.js";
export * from "./services/audit.model.js";
export * from "./services/service.js";
export * from "./services/clientcertificatefilter.service.js";
export * from "./services/cluster.service.js";
export * from "./services/storecluster.service.js";
export * from "./services/binary.service.js";
export * from "./configurations/configuration.service.js";
export * from "./rest/irest.js";
export * from "./rest/restoperationstransport.service.js";
export * from "./rest/operationstransport.service.js";
export * from "./services/operationstransport.js";
export * from "./rest/router.service.js";
export * from "./rest/hooks.js";
export * from "./rest/originfilter.js";
export * from "./session/manager.model.js";
export * from "./session/cookie.js";
export * from "./session/session.js";
export * from "./session/scope.js";
export * from "./session/live.js";
export * from "./session/user.js";
export * from "./templates/templates.js";

export * from "./services/iservice.js";
export * from "./application/bootcache.js";
export * from "./application/iconfiguration.js";
export * from "./models/types.js";
export * from "./cache/cache.js";
export * from "./services/featureflags.js";
export * from "./services/featureflags.service.js";
export { escape, WebdaQLError } from "@webda/ql";
export type { WebdaQLStatement, WebdaQLString } from "@webda/ql";

export * from "./application/parameters.js";
export * from "./application/modelconfiguration.js";
export {
  getContent,
  putContent,
  parseContentUrl,
  lookupMimeType,
  toReadable,
  ContentStorages,
  FileContentStorage,
  defaultFileContentStorage,
  MemoryContentStorage,
  ContentNotFoundError,
  ContentExistsError,
  ContentCredentialNotFoundError,
  ContentStorageNotFoundError,
  JSONUtils
} from "@webda/utils";
export type { ContentBody, ContentPutOptions, ContentGetOptions, ContentInfo, ContentStorage } from "@webda/utils";
export {
  checkOutboundPolicy,
  checkOutboundUrl,
  isOutboundAddressAllowed,
  normalizeOutboundHost,
  normalizeOutboundUrl,
  outboundRequest,
  OutboundError
} from "@webda/utils";
export type { OutboundPolicy, OutboundRequestInit, OutboundResponse, OutboundErrorCode } from "@webda/utils";
export { SafeRegExp, SafeRegExpBudgetError, SafeRegExpError } from "@webda/utils";
export type { SafeRegExpOptions } from "@webda/utils";
// Sealed fields: only types and errors are re-exported from the root. The WebCrypto helpers live in
// `src/sealed/index.ts` (generic names such as `concat`/`utf8` stay out of the root namespace).
// The root `SealedFormatError` is the HTTP one (400, `errors/sealed.ts`); the isomorphic error of the same name stays
// in `src/sealed/` and is mapped to it by `SealedField`.
export {
  KeyringPinError,
  type EscrowBlob,
  type Keyring,
  type KeyringBlob,
  type PublicKeyEntry,
  type SealedEnvelope
} from "./sealed/index.js";

// Refuse a second copy of the package, see registerWebdaPackage
registerWebdaPackage("@webda/core", import.meta.url);
