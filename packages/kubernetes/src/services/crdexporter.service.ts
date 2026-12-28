import * as k8s from "@kubernetes/client-node";
import { Command, Service, useCore } from "@webda/core";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRbac, RbacGrant } from "../crd/rbac.js";
import { KubernetesOperator } from "../operator/operator.service.js";
import { describeNames } from "../stores/kubernetesrepository.js";
import { KubernetesStore, toTypedCrd } from "../stores/kubernetesstore.service.js";
import { KubernetesClusterService } from "./cluster.service.js";

/**
 * Export the CustomResourceDefinitions of the Kubernetes stores and the RBAC rules they and the operators need
 *
 * Exposes the `webda kubernetes crd export`, `webda kubernetes crd install` and `webda kubernetes rbac export` commands
 *
 * @WebdaModda
 */
export default class KubernetesCrdExporter extends Service {
  /**
   * Write one CustomResourceDefinition per model of every Kubernetes store
   *
   * @param target - Folder to write the definitions to, as `<plural>.<group>.yaml`
   */
  @Command("kubernetes crd export", {
    description: "Export the CustomResourceDefinitions of the Kubernetes stores",
    requires: ["kubernetes-crd-export"],
    phase: "resolved"
  })
  async crdExport(target: string = "./crds"): Promise<void> {
    mkdirSync(target, { recursive: true });
    const exported = new Map<string, { store: string; content: string }>();
    for (const service of Object.values(useCore().getServices())) {
      if (!(service instanceof KubernetesStore)) continue;
      for (const crd of service.getCrds()) {
        const content = k8s.dumpYaml(toTypedCrd(crd));
        const previous = exported.get(crd.metadata.name);
        if (previous && previous.content !== content) {
          throw new Error(
            `The stores ${previous.store} and ${service.getName()} define ${crd.metadata.name} differently`
          );
        }
        exported.set(crd.metadata.name, { store: service.getName(), content });
      }
    }
    for (const [name, { content }] of exported) {
      const filename = join(target, `${name}.yaml`);
      this.log("DEBUG", `Exporting ${filename}`);
      writeFileSync(filename, content);
    }
    // The count is logged, not returned: a command result is its exit code
    this.log("INFO", `Exported ${exported.size} CustomResourceDefinitions`);
  }

  /**
   * Create or replace the CustomResourceDefinitions of every Kubernetes store
   *
   * For a Job with a service account of its own: the application then runs without the right to change definitions
   */
  @Command("kubernetes crd install", {
    description: "Create or update the CustomResourceDefinitions of the Kubernetes stores",
    requires: ["kubernetes-crd-export"],
    phase: "resolved"
  })
  async crdInstall(): Promise<void> {
    for (const service of Object.values(useCore().getServices())) {
      if (service instanceof KubernetesStore) await service.installCrds();
    }
  }

  /**
   * Move the fields only the application writes from the spec of the resources to their status, for every store with
   * `serverFieldsFromSpec`
   *
   * @throws Error when no store has it
   */
  @Command("kubernetes crd migrate", {
    description: "Move the fields only the application writes from the spec of the resources to their status",
    requires: ["kubernetes-crd-export"],
    phase: "resolved"
  })
  async crdMigrate(): Promise<void> {
    const stores = Object.values(useCore().getServices()).filter(
      service => service instanceof KubernetesStore && service.getParameters().serverFieldsFromSpec
    ) as KubernetesStore[];
    if (!stores.length) throw new Error("No store has `serverFieldsFromSpec: true`: nothing is migrated");
    for (const store of stores) {
      const { resources, empty } = await store.migrateServerFields();
      this.log("INFO", `${store.getName()}: ${resources} resources have their server fields in their status`);
      if (empty.length) {
        this.log(
          "WARN",
          `${store.getName()}: ${empty.length} resources reconciled before have none of these fields, check that it is ` +
            `expected before you go on: ${describeNames(empty)}`
        );
      }
    }
  }

  /**
   * Write the service accounts, Roles, ClusterRole and bindings the Kubernetes stores and operators need
   *
   * @param target - File to write the manifests to
   * @param serviceAccount - Service account running the application
   * @param serviceAccountNamespace - Namespace of the service accounts
   * @param name - Name of the Roles, ClusterRole and bindings
   * @param installServiceAccount - Service account running `kubernetes crd install`, `<name>-install` by default with `installCrds`
   */
  @Command("kubernetes rbac export", {
    description: "Export the RBAC rules of the Kubernetes stores and operators",
    requires: ["kubernetes-crd-export"],
    phase: "resolved"
  })
  async rbacExport(
    target: string = "./rbac.yaml",
    serviceAccount: string = "webda",
    serviceAccountNamespace: string = "default",
    name: string = "webda",
    installServiceAccount?: string
  ): Promise<void> {
    if (serviceAccount === "default") {
      this.log("WARN", "Every pod of the namespace without a service account runs as 'default': use a dedicated one");
    }
    const grants: RbacGrant[] = [];
    for (const service of Object.values(useCore().getServices())) {
      if (service instanceof KubernetesStore) {
        const { installCrds } = service.getParameters();
        grants.push(...service.getRbacGrants(installCrds || !!installServiceAccount));
        if (installCrds && installServiceAccount !== serviceAccount) {
          this.log(
            "WARN",
            `The store ${service.getName()} creates its definitions at init, which the account of the application has no right to ` +
              "do: run `webda kubernetes crd install` with the install account and remove `installCrds`, or give the right to " +
              `the application with --installServiceAccount ${serviceAccount}`
          );
        }
      } else if (service instanceof KubernetesOperator || service instanceof KubernetesClusterService) {
        grants.push(...service.getRbacGrants());
      }
    }
    const manifests = buildRbac(grants, { name, serviceAccount, serviceAccountNamespace, installServiceAccount });
    writeFileSync(target, manifests.map(manifest => k8s.dumpYaml(manifest)).join("---\n"));
    this.log("INFO", `Exported ${manifests.length} RBAC objects to ${target}`);
  }
}

export { KubernetesCrdExporter };
