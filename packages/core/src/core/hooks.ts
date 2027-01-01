import type { IStore } from "./icore.js";
import { useInstanceStorage } from "./instancestorage.js";
import pkg from "node-machine-id";
import { type Model, type ModelClass, readOneByOne, type Repository, useRepository } from "@webda/models";
import type { CustomConstructor } from "@webda/utils";
import type { Service } from "../services/service.js";
import type CryptoService from "../services/cryptoservice.service.js";
import type { TokenService } from "../services/token.service.js";
import type { Store } from "../stores/store.js";
import type { ModelMetadata } from "@webda/compiler";
import { useModel } from "../application/hooks.js";
import type { Core } from "./core.js";
import type { SessionManager } from "../session/manager.model.js";
import type { IUser } from "../models/types.js";
import type { ClientCertificate } from "../contexts/clientcertificate.js";
import type { Context } from "../contexts/icontext.js";
const { machineIdSync } = pkg;

/**
 * Get the current core
 * @returns the current core
 */
export function useCore<T extends Core = Core>(): T {
  return useInstanceStorage().core as T;
}

/**
 * Set the current core
 * @param core - the Core instance
 */
export function setCore(core: Core) {
  useInstanceStorage().core = core;
}

/**
 * Services Map
 */
export interface ServicesMap {
  /**
   * Registry
   */
  Registry: Store;
  /**
   * Crypto service
   */
  CryptoService: CryptoService;
  /**
   * Token service
   */
  TokenService: TokenService;
  /**
   * Session manager
   */
  SessionManager: SessionManager;
}

/**
 * Represent a service name in webda
 *
 * Useful for referencing other services within the framework
 * @serviceName
 * @schemaInherits
 */
export type ServiceName = keyof ServicesMap;

/**
 * Get a service by name
 * @param name - the name to use
 * @returns the result map
 */
export function useService<K extends keyof ServicesMap>(name: K): ServicesMap[K];
//export function useService<T = Service>(name: ServiceName): T;
export function useService(name: ServiceName) {
  return useCore().getService(name) as Service;
}

/**
 * When you want to use a service that is not defined in the ServicesMap, you can use this function
 * @param name - the name to use
 * @returns the result
 */
export function useDynamicService<T = Service>(name: string): T {
  return useService(name as keyof ServicesMap) as T;
}

/**
 * Get the metadata for a model
 * @param object - the target object
 * @param name - the name to use
 * @returns the result
 */
export function useModelMetadata(name: string | Model | ModelClass): ModelMetadata {
  if (name && typeof name !== "string" && "Metadata" in name && name.Metadata) {
    return name.Metadata as ModelMetadata;
  }
  return useModel(name as string | Model)?.Metadata;
}

/**
 * Get the store that serves a model: the one that lists it or its closest ancestor, the `Registry` otherwise
 * @param name - the model, its class or its identifier
 * @returns the store
 */
export function useModelStore<T extends Model>(name: string | T | CustomConstructor<T>): IStore {
  return useCore().getModelStore(name);
}

/**
 * Get the repository for a model, typed as Repository
 * @param name - the name to use
 * @returns the result
 */
export function useModelRepository<T extends Model>(
  name: string | T | CustomConstructor<T>
): Repository<ModelClass<T>> {
  return useRepository(useModel(name as string | T) as unknown as ModelClass<T>) as Repository<ModelClass<T>>;
}

/**
 * Get a machine id
 * @returns the result
 */
export function getMachineId() {
  try {
    return process.env["WEBDA_MACHINE_ID"] || machineIdSync();
    /* v8 ignore start */
  } catch (err) {
    // Useful in k8s pod
    return process.env["HOSTNAME"];
  }
  /* v8 ignore stop */
}

/**
 * Resolves a user id into a user instance
 */
export interface UserResolver {
  /**
   * Resolve operation
   * @param userId - user id
   * @returns the user or undefined
   */
  resolve(userId: string): Promise<IUser | undefined>;
  /**
   * Resolve several users at once, for the checks of the open connections: they are resolved one by one without it
   * @param userIds - user ids
   * @returns the users in the same order, undefined for the ones that do not exist
   */
  resolveMany?(userIds: string[]): Promise<(IUser | undefined)[]>;
}

/**
 * Read objects by key: together when the repository can, one by one otherwise
 * @param repository - the repository
 * @param keys - the keys
 * @returns the objects in the same order, undefined for the ones that do not exist
 */
export async function readMany(repository: any, keys: string[]): Promise<any[]> {
  if (typeof repository.getMany === "function") {
    return repository.getMany(keys);
  }
  return readOneByOne(keys, async key => ((await repository.exists(key)) ? repository.get(key) : undefined));
}

const defaultUserResolver: UserResolver = {
  resolve: async (userId: string) => {
    const store = useModelStore("User") as any;
    const repo = store.getRepository(useModel("User")) as any;
    if (!(await repo.exists(userId))) {
      return undefined;
    }
    return <IUser>(<unknown>await repo.get(userId));
  },
  resolveMany: async (userIds: string[]) =>
    readMany((useModelStore("User") as any).getRepository(useModel("User")), userIds)
};
let userResolver: UserResolver = defaultUserResolver;

/**
 * Replace the user resolver (undefined restores the default "User" model lookup)
 * @param resolver - resolver
 */
export function registerUserResolver(resolver: UserResolver | undefined): void {
  userResolver = resolver ?? defaultUserResolver;
}

/**
 * Return the active user resolver
 * @returns the active user resolver
 */
export function useUserResolver(): UserResolver {
  return userResolver;
}

/**
 * User authenticated by a client certificate
 */
export interface CertificateResolution {
  /**
   * User id
   */
  userId: string;
  /**
   * Ident used
   */
  identId: string;
  /**
   * Roles of the session
   */
  roles?: string[];
}

/**
 * Resolves a verified client certificate into a user
 */
export interface CertificateResolver {
  /** Whether a certificate authenticates on its own or adds a factor to an existing session */
  readonly mode?: "login" | "factor";
  /**
   * Resolve certificate
   * @param cert - verified client certificate
   * @param context - context of the request
   * @returns the user authenticated by the certificate, undefined when the certificate is unknown or refused
   */
  resolveCertificate(cert: ClientCertificate, context: Context): Promise<CertificateResolution | undefined>;
}

let certificateResolver: CertificateResolver | undefined;

/**
 * Register the client certificate resolver (undefined removes it: client certificates then authenticate nobody)
 * @param resolver - resolver
 */
export function registerCertificateResolver(resolver: CertificateResolver | undefined): void {
  certificateResolver = resolver;
}

/**
 * Return the active client certificate resolver, if any
 * @returns the active client certificate resolver, if any
 */
export function useCertificateResolver(): CertificateResolver | undefined {
  return certificateResolver;
}
