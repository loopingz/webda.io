/**
 * A rule of a Role or ClusterRole
 */
export interface PolicyRule {
  /**
   * API groups
   */
  apiGroups: string[];
  /**
   * Resources
   */
  resources: string[];
  /**
   * Verbs
   */
  verbs: string[];
  /**
   * Names of the objects the rule is limited to, every object when unset
   *
   * Kubernetes does not know the name of an object being created: `create` cannot be limited.
   */
  resourceNames?: string[];
}

/**
 * Rights a service needs: in a namespace, or cluster wide
 */
export interface RbacGrant {
  /**
   * Namespace of the rights, undefined for cluster wide rights
   */
  namespace?: string;
  /**
   * Rule
   */
  rule: PolicyRule;
  /**
   * A right to install the application, not to run it: it is given to another service account
   */
  install?: boolean;
}

/**
 * Rules to create objects of known names, then read and update them only
 * @param apiGroup - the API group
 * @param resource - the resource
 * @param names - the names of the objects
 * @returns the rules
 */
export function namedRules(apiGroup: string, resource: string, names: string[]): PolicyRule[] {
  const rule = { apiGroups: [apiGroup], resources: [resource] };
  return [
    { ...rule, verbs: ["get", "update"], resourceNames: names },
    { ...rule, verbs: ["create"] }
  ];
}

/**
 * Subject and names of the generated objects
 */
export interface RbacOptions {
  /**
   * Name of the Roles, ClusterRole and their bindings
   */
  name: string;
  /**
   * Service account running the application
   */
  serviceAccount: string;
  /**
   * Service account installing the application, `<name>-install` by default
   */
  installServiceAccount?: string;
  /**
   * Namespace of the service accounts
   */
  serviceAccountNamespace: string;
}

/**
 * Build the service accounts, the Roles (one per namespace), the ClusterRole and their bindings granting them the rights
 *
 * Identical rules are merged. The rights to install are in roles of their own, `<name>-install`, for their own account.
 * The `default` account always exists: it is not in the manifests.
 * @param grants - the rights
 * @param options - names and subjects
 * @returns the manifests
 */
export function buildRbac(grants: RbacGrant[], options: RbacOptions): any[] {
  const installName = `${options.name}-install`;
  const parts = [
    { name: options.name, account: options.serviceAccount, grants: grants.filter(grant => !grant.install) },
    {
      name: installName,
      account: options.installServiceAccount ?? installName,
      grants: grants.filter(grant => grant.install)
    }
  ].filter(part => part.grants.length);
  const namespace = options.serviceAccountNamespace;
  const accounts = new Set(parts.map(part => part.account).filter(account => account !== "default"));
  return [
    ...[...accounts].map(name => ({ apiVersion: "v1", kind: "ServiceAccount", metadata: { name, namespace } })),
    ...parts.flatMap(part => buildRoles(part.grants, part.name, part.account, namespace))
  ];
}

/**
 * Build the roles of a service account and their bindings
 * @param grants - the rights
 * @param name - the name of the roles and bindings
 * @param serviceAccount - the service account
 * @param serviceAccountNamespace - its namespace
 * @returns the manifests
 */
function buildRoles(grants: RbacGrant[], name: string, serviceAccount: string, serviceAccountNamespace: string): any[] {
  const byScope = new Map<string | undefined, PolicyRule[]>();
  for (const { namespace, rule } of grants) {
    const rules = byScope.get(namespace) ?? [];
    if (!rules.some(r => JSON.stringify(r) === JSON.stringify(rule))) rules.push(rule);
    byScope.set(namespace, rules);
  }
  const subjects = [{ kind: "ServiceAccount", name: serviceAccount, namespace: serviceAccountNamespace }];
  const manifests: any[] = [];
  // Cluster wide first, then the namespaces in order (sort never compares undefined)
  const namespaces = [...byScope.keys()].filter(n => n !== undefined).sort();
  const scopes = byScope.has(undefined) ? [undefined, ...namespaces] : namespaces;
  for (const namespace of scopes) {
    const kind = namespace === undefined ? "ClusterRole" : "Role";
    const metadata = { name, ...(namespace !== undefined ? { namespace } : {}) };
    manifests.push(
      { apiVersion: "rbac.authorization.k8s.io/v1", kind, metadata, rules: byScope.get(namespace) },
      {
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: `${kind}Binding`,
        metadata,
        roleRef: { apiGroup: "rbac.authorization.k8s.io", kind, name },
        subjects
      }
    );
  }
  return manifests;
}
