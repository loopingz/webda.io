import * as k8s from "@kubernetes/client-node";
import {
  EventRepository,
  getProtectedAttributes,
  getReadOnlyAttributes,
  getServerOnlyAttributes,
  InstanceCache,
  Store,
  StoreParameters,
  useModel,
  useModelId,
  useModelMetadata
} from "@webda/core";
import type { ModelClass, Repository } from "@webda/core";
import { checkResourceKey, getCrdNames } from "../crd/naming.js";
import { namedRules, type RbacGrant } from "../crd/rbac.js";
import { buildCrd, CustomResourceDefinition } from "../crd/schema.js";
import { getKubernetesApiClient, K8sConfiguration, KubernetesParameters } from "../utils/client.js";
import { describeNames, KubernetesRepository } from "./kubernetesrepository.js";
import { CustomResources, isApiStatus, WriteTracker } from "./resources.js";
import { ResourceWatcher } from "./watcher.js";

/**
 * The typed object of a CustomResourceDefinition manifest, as the API client serializes it
 * @param crd - the manifest
 * @returns the typed object
 */
export function toTypedCrd(crd: CustomResourceDefinition): k8s.V1CustomResourceDefinition {
  // The API client serializes typed (camelCase) objects: loadYaml types the manifest
  return k8s.loadYaml<k8s.V1CustomResourceDefinition>(JSON.stringify(crd));
}

/**
 * Kubernetes store parameters
 */
export class KubernetesStoreParameters extends StoreParameters implements KubernetesParameters {
  /**
   * Kubernetes configuration, the pod's service account or the local kubeconfig when unset
   *
   * Can be encrypted with `webda config encrypt`
   * @secret users.token,users.password,users.keyData,users.authProvider
   */
  config?: string | K8sConfiguration;
  /**
   * Kubernetes context to use
   */
  context?: string;
  /**
   * Milliseconds before a request to the Kubernetes API is aborted
   * @default 10000
   */
  timeout?: number;
  /**
   * API group of the custom resources, e.g. `myapp.example.com`
   */
  group: string;
  /**
   * API version of the custom resources
   * @default "v1"
   */
  version?: string;
  /**
   * Namespace of the custom resources, ignored when the scope is Cluster
   * @default "default"
   */
  namespace?: string;
  /**
   * Scope of the custom resources
   * @default "Namespaced"
   */
  scope?: "Namespaced" | "Cluster";
  /**
   * Fields mirrored as labels, by model identifier: queries with `=` or `IN` on them are filtered by the API server
   */
  labelFields?: Record<string, string[]>;
  /**
   * Fields stored in the status, by model identifier: written through the status subresource
   */
  statusFields?: Record<string, string[]>;
  /**
   * Read the fields only the application writes (`@readOnly`, `@serverOnly`, behaviors) from the spec when the status
   * does not have them, for the resources written before they were stored in the status. The definitions keep them
   * declared in the spec, and saving an object, the operator or `webda kubernetes crd migrate` moves them.
   *
   * Whoever can write the resources chooses their values meanwhile: only for the time of the migration.
   * @default false
   */
  serverFieldsFromSpec?: boolean;
  /**
   * Create or update the CustomResourceDefinitions at init, needs the rights on
   * `customresourcedefinitions.apiextensions.k8s.io`: whoever has them can change the definitions of the cluster, prefer
   * `webda kubernetes crd install` with a service account of its own
   * @default false
   */
  installCrds?: boolean;
  /**
   * Attempts of a read-modify-write before giving up on conflicts
   * @default 5
   */
  maxRetries?: number;
  /**
   * Watch the resources and emit the repository events (`Created`, `Updated`, `Deleted`) of the changes made by others
   * than this process: kubectl, GitOps, another replica
   * @default false
   */
  watch?: boolean;

  /**
   * @override
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    if (!this.group) {
      throw new Error("A group is required for the Kubernetes store, e.g. myapp.example.com");
    }
    this.timeout ??= 10000;
    this.version ??= "v1";
    this.namespace ??= "default";
    this.scope ??= "Namespaced";
    this.labelFields ??= {};
    this.statusFields ??= {};
    this.serverFieldsFromSpec ??= false;
    this.installCrds ??= false;
    this.maxRetries ??= 5;
    this.watch ??= false;
    return this;
  }
}

/**
 * Store models as Kubernetes custom resources
 *
 * Each model listed in `models` is a CustomResourceDefinition of the store's group, named after the model plural;
 * its subclasses share its resources. The primary key is the name of the resource: it must be a lowercase DNS
 * subdomain (a composite key needs `-` or `.` as separator).
 *
 * Kubernetes is not a database: use it for configuration-like models (tens to thousands of objects of at most
 * ~1.5 MiB), queries are evaluated in memory.
 *
 * @WebdaModda
 */
export class KubernetesStore<K extends KubernetesStoreParameters = KubernetesStoreParameters> extends Store<K> {
  /**
   * API
   */
  protected api?: k8s.CustomObjectsApi;
  /**
   * Watchers
   */
  protected watchers: ResourceWatcher[] = [];
  /** writes of this process, by resources plural */
  protected trackers = new Map<string, WriteTracker>();

  /**
   * Get the custom objects API client
   * @returns the custom objects API client
   */
  protected getApi(): k8s.CustomObjectsApi {
    this.api ??= getKubernetesApiClient(this.parameters, k8s.CustomObjectsApi);
    return this.api;
  }

  /**
   * Models listed in `models`, each one owning a CustomResourceDefinition
   * @returns the model classes
   */
  getRootModels(): ModelClass[] {
    return Object.entries(this._modelsHierarchy)
      .filter(([, depth]) => depth === 0)
      .map(([id]) => useModel(id));
  }

  /**
   * Each root model has its own custom resources: the keyspace is the root model
   * @param model - the model
   * @returns the identifier of the root model
   * @override
   */
  getKeyspace(model: ModelClass): string {
    return useModelId(this.getRootModel(model))!;
  }

  /**
   * Model whose resources hold the objects of a model: itself when listed in `models`, else its listed ancestor
   * @param model - the model
   * @returns the root model
   * @throws Error when the model is not handled by this store
   */
  getRootModel(model: ModelClass): ModelClass {
    const id = useModelId(model)!;
    if (this._modelsHierarchy[id] === 0) return model;
    for (const ancestor of useModelMetadata(model).Ancestors ?? []) {
      const ancestorId = typeof ancestor === "string" ? ancestor : useModelId(ancestor as any)!;
      if (this._modelsHierarchy[ancestorId] === 0) return useModel(ancestorId);
    }
    throw new Error(`${id} is not handled by the store ${this.getName()}`);
  }

  /**
   * Fields of a root model and its subclasses that only the application writes: `@readOnly` and `@serverOnly` ones,
   * behaviors and `getProtectedAttributes()`. They are stored in the status, never read from the spec.
   *
   * The subclasses share the resources, so the list is the same for all: a resource cannot free a field by naming
   * another model.
   * @param root - the root model
   * @returns the field names, without the primary key
   */
  getServerFields(root: ModelClass): string[] {
    const fields = new Set<string>();
    const models = new Set<ModelClass>([root]);
    // A set iterates over what is added meanwhile
    for (const model of models) {
      const metadata = useModelMetadata(model);
      for (const field of [
        ...getReadOnlyAttributes(model),
        ...getServerOnlyAttributes(model),
        ...(metadata.Relations?.behaviors ?? []).map(relation => relation.attribute),
        ...getProtectedAttributes(model)
      ]) {
        fields.add(field);
      }
      for (const subclass of metadata.Subclasses ?? []) models.add(subclass as unknown as ModelClass);
    }
    return [...fields].filter(field => !(useModelMetadata(root).PrimaryKey as string[]).includes(field));
  }

  /**
   * CustomResourceDefinition of a root model
   * @param model - the root model
   * @returns the definition
   */
  getCrd(model: ModelClass): CustomResourceDefinition {
    const metadata = useModelMetadata(model);
    const id = metadata.Identifier;
    return buildCrd(metadata as any, {
      group: this.parameters.group,
      version: this.parameters.version,
      scope: this.parameters.scope,
      statusFields: this.parameters.statusFields![id],
      serverFields: this.getServerFields(model),
      formerServerFields: this.parameters.serverFieldsFromSpec,
      labelFields: this.parameters.labelFields![id],
      preserveUnknownFields: (metadata.Subclasses ?? []).length > 0,
      // A model with a reconcile method is meant for the KubernetesOperator
      reconciled: typeof (model as any).prototype?.reconcile === "function"
    });
  }

  /**
   * CustomResourceDefinitions of the store
   * @returns one definition per model listed in `models`
   */
  getCrds(): CustomResourceDefinition[] {
    return this.getRootModels().map(model => this.getCrd(model));
  }

  /**
   * Rights the store needs on the Kubernetes API
   * @param install - also the rights to install its definitions, with installCrds by default
   * @returns the rights on its resources, and on its definitions
   */
  getRbacGrants(install: boolean = !!this.parameters.installCrds): RbacGrant[] {
    const crds = this.getCrds();
    const plurals = crds.map(crd => crd.spec.names.plural);
    const namespace = this.parameters.scope === "Cluster" ? undefined : this.parameters.namespace;
    const group = this.parameters.group;
    const grants: RbacGrant[] = [
      {
        namespace,
        rule: { apiGroups: [group], resources: plurals, verbs: ["get", "list", "watch", "create", "update", "delete"] }
      },
      { namespace, rule: { apiGroups: [group], resources: plurals.map(p => `${p}/status`), verbs: ["get", "update"] } }
    ];
    if (install) {
      const names = crds.map(crd => crd.metadata.name);
      // To refuse a definition that would hide values
      grants.push({ namespace, rule: { apiGroups: [group], resources: plurals, verbs: ["list"] }, install: true });
      for (const rule of namedRules("apiextensions.k8s.io", "customresourcedefinitions", names)) {
        grants.push({ rule, install: true });
      }
    }
    return grants;
  }

  /**
   * Refuse to replace a definition by one that hides server fields the resources still have in their spec only
   * @param root - the root model
   * @param current - the installed definition
   * @param crd - the definition to install
   * @throws Error when a resource has such a field
   */
  protected async checkFormerFields(
    root: ModelClass,
    current: k8s.V1CustomResourceDefinition,
    crd: CustomResourceDefinition
  ): Promise<void> {
    const { version } = this.parameters;
    const installed = current.spec?.versions?.find(v => v.name === version)?.schema?.openAPIV3Schema?.properties?.spec;
    const spec = crd.spec.versions[0].schema.openAPIV3Schema.properties!.spec;
    if (!installed || spec["x-kubernetes-preserve-unknown-fields"]) return;
    const hidden = this.getServerFields(root).filter(field => !(field in spec.properties!));
    if (!hidden.length) return;
    const repository = this.createRepository(root);
    const names = (await this.getResources(root).listAll())
      .filter(resource => repository.formerFields(resource).length)
      .map(resource => resource.metadata.name);
    if (names.length) {
      throw new Error(
        `The definition ${crd.metadata.name} is not replaced: it would hide fields that ${names.length} resources only have ` +
          `in their spec (${describeNames(names)}). Set \`serverFieldsFromSpec: true\` on the store ${this.getName()}, install ` +
          "again and run `webda kubernetes crd migrate` before"
      );
    }
  }

  /**
   * Move the server fields of every resource of an earlier version from its spec to its status
   *
   * It can be run again: a resource already migrated is not written.
   * @returns the number of resources, and the names of the ones the operator handled that have none of these fields
   * @throws Error without `serverFieldsFromSpec`, or when a definition does not keep the fields
   */
  async migrateServerFields(): Promise<{ resources: number; empty: string[] }> {
    if (!this.parameters.serverFieldsFromSpec) {
      throw new Error(`Set \`serverFieldsFromSpec: true\` on the store ${this.getName()} to migrate its resources`);
    }
    const result = { resources: 0, empty: <string[]>[] };
    for (const root of this.getRootModels()) {
      if (!this.getServerFields(root).length) continue;
      const repository = this.createRepository(root);
      const reconciled = typeof (root as any).prototype?.reconcile === "function";
      for (const { metadata } of await this.getResources(root).listAll()) {
        const resource = await repository.migrate(metadata.name, reconciled);
        result.resources++;
        if (resource.status?.observedGeneration !== undefined && !repository.hasServerFields(resource)) {
          result.empty.push(metadata.name);
        }
      }
    }
    return result;
  }

  /**
   * Check that the definitions keep the server fields to migrate, on the first resource of each model
   * @throws ResourceNotMigratedError when one does not
   */
  protected async checkDefinitions(): Promise<void> {
    for (const root of this.getRootModels()) {
      const [resource] = (await this.getResources(root).list({ limit: 1 })).items;
      if (!resource) continue;
      try {
        await this.createRepository(root).checkDefinition(resource);
      } catch (err) {
        // Changed meanwhile: the check is done again before the first write
        if (!isApiStatus(err, 409)) throw err;
      }
    }
  }

  /**
   * Create or replace the CustomResourceDefinitions, then wait until they are established
   * @throws Error when a definition would hide fields to migrate
   */
  async installCrds(): Promise<void> {
    const api = getKubernetesApiClient(this.parameters, k8s.ApiextensionsV1Api);
    for (const root of this.getRootModels()) {
      const crd = this.getCrd(root);
      const body = toTypedCrd(crd);
      let current: k8s.V1CustomResourceDefinition | undefined;
      try {
        current = await api.readCustomResourceDefinition({ name: crd.metadata.name });
      } catch (err) {
        if (!isApiStatus(err, 404)) throw err;
      }
      if (current) {
        await this.checkFormerFields(root, current, crd);
        body.metadata!.resourceVersion = current.metadata?.resourceVersion;
        await api.replaceCustomResourceDefinition({ name: crd.metadata.name, body });
        this.log("INFO", `Updated CustomResourceDefinition ${crd.metadata.name}`);
      } else {
        await api.createCustomResourceDefinition({ body });
        this.log("INFO", `Created CustomResourceDefinition ${crd.metadata.name}`);
      }
      for (let attempt = 0; ; attempt++) {
        const current = await api.readCustomResourceDefinition({ name: crd.metadata.name });
        if (current.status?.conditions?.some(c => c.type === "Established" && c.status === "True")) break;
        /* v8 ignore start */
        if (attempt >= 30) throw new Error(`CustomResourceDefinition ${crd.metadata.name} is not established`);
        await new Promise(resolve => setTimeout(resolve, 1000));
        /* v8 ignore stop */
      }
    }
  }

  /**
   * @override
   */
  async init(): Promise<this> {
    if (this.parameters.installCrds) {
      await this.installCrds();
    }
    if (this.parameters.serverFieldsFromSpec) {
      await this.checkDefinitions();
    }
    await super.init();
    if (this.parameters.watch) {
      await this.startWatchers();
    }
    return this;
  }

  /**
   * Watch the resources of every root model
   */
  async startWatchers(): Promise<void> {
    if (this.watchers.length) return;
    this.watchers = this.getRootModels().map(
      root =>
        new ResourceWatcher(this, root, this.getResources(root), err =>
          this.log("WARN", `Watch of ${useModelId(root)} failed`, err)
        )
    );
    await Promise.all(this.watchers.map(watcher => watcher.start()));
  }

  /**
   * @override
   */
  async stop(): Promise<void> {
    await Promise.all(this.watchers.map(watcher => watcher.stop()));
    this.watchers = [];
    await super.stop();
  }

  /**
   * Custom resources of a root model
   * @param root - the root model
   * @returns the resources client
   */
  getResources(root: ModelClass): CustomResources {
    const metadata = useModelMetadata(root);
    checkResourceKey(metadata as any);
    const { plural, kind } = getCrdNames(metadata as any, this.parameters.group);
    // The writes are tracked to tell them from the changes made by others, when watching
    let tracker: WriteTracker | undefined;
    if (this.parameters.watch) {
      tracker = this.trackers.get(plural) ?? new WriteTracker();
      this.trackers.set(plural, tracker);
    }
    return new CustomResources(
      this.getApi(),
      {
        group: this.parameters.group,
        version: this.parameters.version!,
        plural,
        kind,
        namespace: this.parameters.scope === "Cluster" ? undefined : this.parameters.namespace
      },
      tracker
    );
  }

  /**
   * Repository of a model on the resources of its root model, without events
   * @param model - the model class
   * @returns the repository
   */
  createRepository<T extends ModelClass>(model: T): KubernetesRepository<T> {
    const meta = useModelMetadata(model);
    const root = this.getRootModel(model);
    const rootId = useModelId(root)!;
    return new KubernetesRepository<T>(
      model,
      meta.PrimaryKey,
      this.getResources(root),
      {
        statusFields: this.parameters.statusFields![rootId],
        serverFields: this.getServerFields(root),
        serverFieldsFromSpec: this.parameters.serverFieldsFromSpec,
        onIgnoredFields: (name, fields) =>
          this.log("WARN", `${rootId} ${name}: ignored fields of the spec: ${describeNames(fields)}`),
        labelFields: this.parameters.labelFields![rootId],
        maxRetries: this.parameters.maxRetries
      },
      meta.PrimaryKeySeparator
    ).setTableRoot(root);
  }

  /**
   * Build the repository of a model, on the resources of its root model
   * @param model - the model class
   * @returns the repository
   */
  @InstanceCache()
  getRepository<T extends ModelClass>(model: T): Repository<T> {
    const meta = useModelMetadata(model);
    return new EventRepository<T>(
      model,
      meta.PrimaryKey,
      this.createRepository(model),
      meta.PrimaryKeySeparator
    ) as unknown as Repository<T>;
  }

  /**
   * Delete every resource of the store (used in tests)
   */
  async __clean(): Promise<void> {
    for (const root of this.getRootModels()) {
      const resources = this.getResources(root);
      for (const resource of await resources.listAll()) {
        try {
          await resources.delete(resource.metadata.name);
        } catch (err) {
          if (!isApiStatus(err, 404)) throw err;
        }
      }
    }
  }
}

export default KubernetesStore;
