import {
  getSecretSchemas,
  listFullOperations,
  maskConfigurationSecrets,
  useApplication,
  useCore,
  useModelMetadata,
  useRouter
} from "@webda/core";

/**
 * Information about a registered model.
 */
export interface ModelInfo {
  /** Fully-qualified model identifier, e.g. "MyApp/Task" */
  id: string;
  /** Plural name used in REST URLs, e.g. "Tasks" */
  plural: string;
  /** List of action names defined on the model */
  actions: string[];
  /** Relation graph (links, queries, maps, binaries) */
  relations: any;
  /** Identifiers of the registered parent models, closest first */
  ancestors: string[];
  /** Identifiers of the registered models extending this one directly */
  subclasses: string[];
  /** Full raw ModelMetadata object */
  metadata: any;
}

/**
 * Inheritance of the registered models, computed from the class prototype chain.
 *
 * The metadata's `Ancestors` is empty at runtime, so the chain is walked here:
 * only registered models count, intermediate unregistered classes are skipped.
 *
 * @param models - identifier → model class
 * @returns ancestors (closest first) and direct subclasses per identifier
 */
export function computeInheritance(
  models: Record<string, any>
): Record<string, { ancestors: string[]; subclasses: string[] }> {
  const ids = new Map<any, string>();
  for (const [id, model] of Object.entries(models)) {
    if (typeof model === "function" || (model && typeof model === "object")) ids.set(model, id);
  }
  const result: Record<string, { ancestors: string[]; subclasses: string[] }> = {};
  for (const id of Object.keys(models)) result[id] = { ancestors: [], subclasses: [] };
  for (const [id, model] of Object.entries(models)) {
    let parent = model ? Object.getPrototypeOf(model) : null;
    let guard = 0;
    while (parent && parent !== Function.prototype && parent !== Object.prototype && guard++ < 64) {
      const parentId = ids.get(parent);
      if (parentId && parentId !== id) {
        result[id].ancestors.push(parentId);
      }
      parent = Object.getPrototypeOf(parent);
    }
    const direct = result[id].ancestors[0];
    if (direct) result[direct].subclasses.push(id);
  }
  return result;
}

/**
 * Information about a running service.
 */
export interface ServiceInfo {
  /** Service registration name */
  name: string;
  /** Service type string (e.g. "Webda/Router") */
  type: string;
  /** Current lifecycle state (e.g. "running") */
  state: string;
  /** Capabilities advertised by the service */
  capabilities: Record<string, any>;
  /** Service configuration parameters, the secret ones masked */
  configuration: Record<string, any>;
}

/**
 * Information about a registered operation.
 */
export interface OperationInfo {
  /** Operation identifier, e.g. "Task.Create" */
  id: string;
  /** Input schema identifier. "void" means no input. */
  input: string;
  /** Output schema identifier. "void" means no output. */
  output: string;
  /** Parameters schema identifier, if any */
  parameters?: string;
  /** Additional fields from the operation definition */
  [key: string]: any;
}

/**
 * Information about a single route entry.
 */
export interface RouteInfoEntry {
  /** URL path pattern, e.g. "/tasks/{uuid}" */
  path: string;
  /** HTTP methods accepted by this route, e.g. ["GET","POST"] */
  methods: string[];
  /** Name of the executor service */
  executor: string;
}

/**
 * Returns introspection data for all models registered in the application.
 *
 * Each entry contains the model identifier, plural name, action names, relation
 * graph, and the full raw ModelMetadata object.
 *
 * @returns Array of {@link ModelInfo} objects, one per registered model.
 */
export function getModels(): ModelInfo[] {
  const app = useApplication();
  const core = useCore();
  const models = app.getModels();
  const inheritance = computeInheritance(models);
  return Object.entries(models).map(([key, model]) => {
    const metadata = useModelMetadata(model);
    let storeName: string | undefined;
    let storeType: string | undefined;
    try {
      const store = core.getModelStore(model);
      if (store) {
        storeName = store.getName();
        storeType = store.constructor?.name;
      }
    } catch {
      // No store assigned
    }
    return {
      id: metadata?.Identifier || key,
      plural: metadata?.Plural || key,
      actions: Object.keys(metadata?.Actions || {}),
      relations: metadata?.Relations || {},
      ancestors: inheritance[key]?.ancestors ?? [],
      subclasses: inheritance[key]?.subclasses ?? [],
      store: storeName,
      storeType,
      schemas: metadata?.Schemas,
      metadata
    };
  });
}

/**
 * Returns introspection data for a single model by its identifier.
 *
 * @param id - Fully-qualified model identifier, e.g. "MyApp/Task".
 * @returns The matching {@link ModelInfo}, or `undefined` if not found.
 */
export function getModel(id: string): ModelInfo | undefined {
  return getModels().find(m => m.id === id);
}

/**
 * Returns introspection data for all services currently registered with Core.
 *
 * Null / undefined service slots are filtered out before mapping.
 *
 * @returns Array of {@link ServiceInfo} objects, one per registered service.
 */
export function getServices(): ServiceInfo[] {
  const core = useCore();
  const app = useApplication();
  const services = core.getServices();
  const config = maskSecrets({ services: core.getConfiguration?.() || {} }).services;
  return Object.entries(services)
    .filter(([, svc]) => svc != null)
    .map(([name, svc]) => {
      const type = (svc.parameters as any)?.type || "unknown";
      // Collect metric definitions and current values from the service's metrics object
      const metricsInfo: any[] = [];
      const metricsObj = (svc as any).metrics;
      if (metricsObj && typeof metricsObj === "object") {
        for (const [key, metric] of Object.entries(metricsObj)) {
          if (!metric || typeof metric !== "object") continue;
          const m = metric as any;
          try {
            const values = m.hashMap
              ? Object.values(m.hashMap).map((v: any) => ({
                  value: v.value,
                  labels: v.labels
                }))
              : [];
            metricsInfo.push({
              name: key,
              fullName: m.name,
              help: m.help,
              type: m.constructor?.name?.toLowerCase() || "unknown",
              labelNames: m.labelNames || [],
              values
            });
          } catch {
            // Skip unreadable metrics
          }
        }
      }
      return {
        name,
        type,
        state: svc.getState(),
        capabilities: svc.getCapabilities(),
        configuration: config[name] || {},
        schema: app.getSchema?.(app.completeNamespace(type)) || undefined,
        metrics: metricsInfo.length > 0 ? metricsInfo : undefined
      };
    });
}

/**
 * Returns introspection data for all operations registered in the instance storage.
 *
 * The `service` and `method` internal fields are omitted by {@link listOperations};
 * each entry gets a synthetic `id` field added.
 *
 * @returns Array of {@link OperationInfo} objects.
 */
export function getOperations(): OperationInfo[] {
  const ops = listFullOperations();
  const app = useApplication();
  const core = useCore();
  // Build a map of operation ID → full route URL by scanning the router's openapi metadata
  const operationRoutes: Record<string, { url: string; method: string }> = {};
  try {
    const router = useRouter();
    const routes = router.getRoutes();
    for (const [path, infos] of Object.entries(routes)) {
      for (const info of infos as any[]) {
        if (!info.openapi) continue;
        // One route can serve several verbs (PUT and PATCH), each with its own operation
        for (const [method, methodDef] of Object.entries(info.openapi) as [string, any][]) {
          if (methodDef?.operationId) {
            operationRoutes[methodDef.operationId] = { url: path, method: method.toLowerCase() };
          }
        }
      }
    }
  } catch {
    // Router may not be available
  }
  return Object.entries(ops).map(([opId, def]) => {
    const entry: any = { ...def, id: opId };
    // Resolve input/output schema refs to actual JSON Schema objects
    for (const key of ["input", "output"] as const) {
      if (entry[key] && entry[key] !== "void") {
        entry[`${key}Schema`] = app.getSchema?.(entry[key]) || undefined;
      }
    }
    // Enrich rest with full URL from router
    const route = operationRoutes[opId];
    if (route) {
      entry.rest = {
        ...(typeof entry.rest === "object" ? entry.rest : {}),
        url: route.url,
        method: entry.rest?.method || route.method
      };
    }
    // Dedent: find the smallest leading whitespace (skipping the first line which
    // Function.toString() always returns at column 0) and strip it from all lines
    const dedent = (code: string): string => {
      const lines = code.split("\n");
      if (lines.length <= 1) return code;
      // Compute min indent from lines 1+ (skip first line and empty lines)
      const indents = lines
        .slice(1)
        .filter(l => l.trim().length > 0)
        .map(l => (l.match(/^(\s*)/) || ["", ""])[1].length);
      if (indents.length === 0) return code;
      const min = Math.min(...indents);
      if (min === 0) return code;
      return [lines[0], ...lines.slice(1).map(l => l.slice(min))].join("\n");
    };
    // Resolve implementor info
    try {
      if (def.service) {
        const svc: any = core.getService(def.service);
        entry.implementor = { type: "service", name: def.service };
        if (svc && def.method) {
          // For model actions, the real code is on the model prototype
          const actionName = def.context?.action?.name;
          const modelClass: any = def.context?.model;
          if (actionName && modelClass?.prototype?.[actionName]) {
            const fn = modelClass.prototype[actionName];
            const modelId = modelClass.getIdentifier?.() || modelClass.name || def.service;
            entry.implementor = { type: "model", name: modelId, method: actionName };
            entry.implementor.code = dedent((fn.__original || fn).toString());
          } else if (typeof svc[def.method] === "function") {
            entry.implementor.method = def.method;
            const fn = svc[def.method];
            entry.implementor.code = dedent((fn.__original || fn).toString());
          }
        }
      } else if (def.model) {
        const modelClass: any = app.getModel(def.model);
        entry.implementor = { type: "model", name: def.model };
        if (modelClass && def.method) {
          const fn = modelClass.prototype?.[def.method] || modelClass[def.method];
          if (typeof fn === "function") {
            entry.implementor.method = def.method;
            entry.implementor.code = dedent((fn.__original || fn).toString());
          }
        }
      }
    } catch {
      // Service/model may not be resolvable
    }
    // Strip internal fields not useful for the UI
    delete entry.service;
    delete entry.model;
    delete entry.method;
    delete entry.context;
    return entry;
  });
}

/**
 * Returns introspection data for all routes registered with the Router service.
 *
 * A single path can have multiple route entries (one per executor / method set);
 * each is returned as a separate {@link RouteInfoEntry}.
 *
 * @returns Array of {@link RouteInfoEntry} objects.
 */
export function getRoutes(): RouteInfoEntry[] {
  const router = useRouter();
  const routes = router.getRoutes();
  const result: RouteInfoEntry[] = [];
  for (const [path, infos] of Object.entries(routes)) {
    for (const info of infos as any[]) {
      result.push({ path, methods: info.methods, executor: info.executor });
    }
  }
  return result;
}

/**
 * Returns the active application configuration object.
 *
 * This is the merged configuration (global + deployment overrides) that the
 * running application was started with, the values of the secret fields masked.
 *
 * @returns Plain configuration record.
 */
export function getConfig(): Record<string, any> {
  return maskSecrets(useApplication().getConfiguration());
}

/**
 * Copy a configuration without the values of its secret fields.
 *
 * @param configuration - the configuration
 * @returns the copy
 */
function maskSecrets(configuration: Record<string, any> = {}): Record<string, any> {
  return maskConfigurationSecrets(configuration, getSecretSchemas(useApplication())).configuration;
}

/**
 * Returns project information including package.json data, git info, and deployment details.
 *
 * Adds the current working directory to the result.
 *
 * @returns Project information or a minimal fallback from package.json.
 */
export function getAppInfo(): Record<string, any> {
  const app = useApplication();
  const projectInfo = app.getProjectInfo?.();
  if (projectInfo) {
    return { ...projectInfo, workingDirectory: process.cwd() };
  }
  // Fallback for unpacked apps without full project info
  const pkg = app.getPackageDescription();
  return {
    package: pkg,
    workingDirectory: process.cwd()
  };
}
