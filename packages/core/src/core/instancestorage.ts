import { AsyncLocalStorage } from "async_hooks";
import { OperationDefinitionInfo } from "./icore.js";
import { ContextProvider } from "../contexts/icontext.js";
import { IRouter } from "../rest/irest.js";
import type { Application } from "../application/application.js";
import type { Core } from "./core.js";
import type { LoginMfaPolicy, SecondFactorProvider } from "../models/mfa.model.js";
import type { CronDefinition } from "../services/cron.service.js";

/**
 * Instance storage type definition
 */
export type InstanceStorage = Partial<{
  // Used to store the application
  application: Application;
  // Used to store the operations
  operations: { [key: string]: OperationDefinitionInfo };
  // Used to store the core
  core: Core;
  // Used to store the context providers
  contextProviders: ContextProvider[];
  // Used to store caches
  caches?: any;
  // Used to store the router
  router: IRouter;
  // Interruptable process
  interruptables: Set<{ cancel: () => Promise<void> }>;
  // Awaited operation authorizers (see registerOperationAuthorizer)
  operationAuthorizers: Set<(...args: any[]) => Promise<any>>;
  // Protected resource servers (see registerProtectedResource)
  protectedResources: { path: string; uri?: string }[];
  // Transaction participants of the operations (see registerOperationTransactionParticipant)
  operationTransactionParticipants: Set<any>;
  // Second factor methods available to the MFA behavior (see registerSecondFactor)
  secondFactors: Map<string, SecondFactorProvider>;
  loginMfa: LoginMfaPolicy;
  // Crons registered from other sources than @Cron (see CronService.register)
  crons: CronDefinition[];
  // Feature flag providers (see registerFeatureFlagProvider)
  featureFlagProviders: { provider: any; priority: number }[];
  // Feature flags pattern mappings (see registerOperationFeatureFlag)
  operationFeatureFlags: { pattern: string; flag: string }[];
}>;

// Test are transpiling and creating several instances of 'instancestorage.ts'
const webdaProcess = process as NodeJS.Process & { webdaInstanceStorage?: AsyncLocalStorage<InstanceStorage> };
webdaProcess.webdaInstanceStorage ??= new AsyncLocalStorage<InstanceStorage>();
const storage = webdaProcess.webdaInstanceStorage;

/**
 * Retrieve the current async-local InstanceStorage, throwing if called outside a storage context
 * @returns the result
 */
export function useInstanceStorage(): InstanceStorage {
  const store = storage.getStore();
  if (!store) {
    throw new Error("Webda launched outside of a InstanceStorage context");
  }
  return store;
}

/**
 * Run a function within an async-local InstanceStorage context, merging with defaults
 * @param instanceStorage - the instance storage
 * @param fn - the function to wrap
 * @returns the result
 */
export function runWithInstanceStorage<T>(instanceStorage: InstanceStorage = {}, fn: () => T): T {
  return storage.run(
    {
      application: undefined,
      operations: {},
      core: undefined,
      contextProviders: [],
      router: undefined,
      interruptables: new Set(),
      operationAuthorizers: new Set(),
      featureFlagProviders: [],
      operationFeatureFlags: [],
      ...instanceStorage
    },
    fn
  );
}

/**
 * Create a hook that is present in the instance storage
 * @param hookName - the hook name
 * @returns the result
 */
export function createCoreHook<K extends keyof InstanceStorage>(
  hookName: K
): [<T extends InstanceStorage[K]>() => T, (value: InstanceStorage[K]) => void] {
  return [
    () => <any>useInstanceStorage()[hookName],
    (value: InstanceStorage[K]) => {
      useInstanceStorage()[hookName] = value;
    }
  ];
}

/**
 * Reserved instance type definition
 */
type ReservedInstance = keyof InstanceStorage;

/**
 * Create a custom hook that is not reserved
 * @param hookName - the hook name
 * @returns the result
 */
export function createHook<T extends string>(
  hookName: T & Exclude<T, ReservedInstance>
): [() => T, (value: T) => void] {
  return [
    () => (<any>useInstanceStorage())[hookName],
    (value: T) => {
      (<any>useInstanceStorage())[hookName] = value;
    }
  ];
}

/**
 * Register a cancelable process so it can be interrupted on shutdown
 * @param process - the process to manage
 * @param process.cancel - the cancel callback
 */
export function registerInteruptableProcess(process: { cancel: () => Promise<void> }) {
  const instance = useInstanceStorage();
  instance.interruptables ??= new Set();
  instance.interruptables.add(process);
}

/**
 * Unregister a previously registered cancelable process
 * @param process - the process to manage
 * @param process.cancel - the cancel callback
 */
export function unregisterInteruptableProcess(process: { cancel: () => Promise<void> }) {
  useInstanceStorage().interruptables?.delete(process);
}
