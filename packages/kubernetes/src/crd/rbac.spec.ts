import { suite, test } from "@webda/test";
import * as assert from "assert";
import { buildRbac, namedRules } from "./rbac.js";

@suite
class RbacTest {
  @test
  roles() {
    const rule = { apiGroups: ["a.b"], resources: ["items"], verbs: ["get"] };
    const lease = { apiGroups: ["coordination.k8s.io"], resources: ["leases"], verbs: ["get"] };
    const manifests = buildRbac(
      [{ namespace: "apps", rule }, { namespace: "apps", rule }, { namespace: "apps", rule: lease }, { rule }],
      { name: "webda", serviceAccount: "api", serviceAccountNamespace: "apps" }
    );
    assert.deepStrictEqual(
      manifests.map(m => `${m.kind}/${m.metadata.namespace ?? ""}`),
      ["ServiceAccount/apps", "ClusterRole/", "ClusterRoleBinding/", "Role/apps", "RoleBinding/apps"]
    );
    assert.deepStrictEqual(manifests.shift(), {
      apiVersion: "v1",
      kind: "ServiceAccount",
      metadata: { name: "api", namespace: "apps" }
    });
    // Identical rules are merged
    assert.deepStrictEqual(manifests[2].rules, [rule, lease]);
    assert.deepStrictEqual(manifests[3].roleRef, {
      apiGroup: "rbac.authorization.k8s.io",
      kind: "Role",
      name: "webda"
    });
    assert.deepStrictEqual(manifests[1].subjects, [{ kind: "ServiceAccount", name: "api", namespace: "apps" }]);
    assert.deepStrictEqual(buildRbac([], { name: "w", serviceAccount: "s", serviceAccountNamespace: "n" }), []);
  }

  @test
  installRights() {
    const rule = { apiGroups: ["a.b"], resources: ["items"], verbs: ["get"] };
    const [named, create] = namedRules("apiextensions.k8s.io", "customresourcedefinitions", ["items.a.b"]);
    assert.deepStrictEqual(named.resourceNames, ["items.a.b"]);
    assert.deepStrictEqual(named.verbs, ["get", "update"]);
    // The API server refuses every creation of a rule with names
    assert.deepStrictEqual(create.verbs, ["create"]);
    assert.strictEqual(create.resourceNames, undefined);
    const grants = [{ namespace: "apps", rule }, ...[named, create].map(r => ({ rule: r, install: true }))];
    const summary = (options: any) =>
      buildRbac(grants, { name: "webda", serviceAccountNamespace: "apps", ...options }).map(
        m => `${m.kind}/${m.metadata.name}${m.subjects ? `:${m.subjects[0].name}` : ""}`
      );
    assert.deepStrictEqual(summary({ serviceAccount: "webda" }), [
      "ServiceAccount/webda",
      "ServiceAccount/webda-install",
      "Role/webda",
      "RoleBinding/webda:webda",
      "ClusterRole/webda-install",
      "ClusterRoleBinding/webda-install:webda-install"
    ]);
    // The same account for both is a choice, the default one always exists
    assert.deepStrictEqual(summary({ serviceAccount: "default", installServiceAccount: "default" }), [
      "Role/webda",
      "RoleBinding/webda:default",
      "ClusterRole/webda-install",
      "ClusterRoleBinding/webda-install:default"
    ]);
  }
}
