import { Command, CronDefinition, CronService, Service, templateVariables } from "@webda/core";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { CronReplace } from "../cron.js";
import { KubernetesOperator } from "../operator/operator.service.js";
import { KubernetesStore } from "../stores/kubernetesstore.service.js";
import { usesPodToken } from "../utils/podsecurity.js";
import { KubernetesClusterService } from "./cluster.service.js";
import { KubeRunner } from "./kuberunner.service.js";

/**
 * Default CronJob template used when no template is provided
 */
export const K8S_DEFAULT_CRON_DEFINITION = `apiVersion: batch/v1
kind: CronJob
metadata:
  name: \${cron.operationName.toLowerCase()}-\${cron.cronId}
spec:
  concurrencyPolicy: Forbid
  failedJobsHistoryLimit: 1
  jobTemplate:
    spec:
      template:
        spec:
          automountServiceAccountToken: \${resources.automountServiceAccountToken}
          serviceAccountName: \${resources.serviceAccount}
          containers:
            - image: \${resources.tag}
              imagePullPolicy: Always
              name: scheduled-job
              resources: {}
              command: ["/webda/node_modules/.bin/webda"]
              args: ["cron", "run", "--id", "\${cron.cronId}"]
              securityContext:
                allowPrivilegeEscalation: false
                capabilities:
                  drop: ["ALL"]
          restartPolicy: Never
          securityContext:
            runAsNonRoot: true
            runAsUser: 1000
            runAsGroup: 1000
            fsGroup: 1000
            seccompProfile:
              type: RuntimeDefault
          terminationGracePeriodSeconds: 30
  schedule: "\${cron.cron}"
  successfulJobsHistoryLimit: 3
`;

/**
 * Export the application crons as Kubernetes resources
 *
 * Exposes the `webda kubernetes cronExport` command
 *
 * @WebdaModda
 */
export default class KubernetesCronExporter extends Service {
  /**
   * Export all application Cron as Kubernetes resources
   *
   * Each resource runs `webda cron run --id <cronId>`, which calls the cron operation with its input
   *
   * @param template - Template file to use, default to a Kubernetes CronJob
   * @param target - Folder to write the resources to
   * @param filenameTemplate - Filename template to use
   * @param image - Image to use in the default template
   * @param serviceAccount - Service account of the jobs in the default template
   * @param automountServiceAccountToken - Mount the token of the service account in the default template: by default, only when the application has a service using the Kubernetes API
   */
  @Command("kubernetes cronExport", {
    description: "Export all application Cron as template",
    requires: ["kubernetes-cron-export"],
    phase: "resolved"
  })
  async cronExport(
    template?: string,
    target: string = "./crons",
    filenameTemplate: string = "${operationId.toLowerCase()}-${cronId}.${ext}",
    image?: string,
    serviceAccount: string = "default",
    automountServiceAccountToken?: boolean
  ): Promise<void> {
    let ext: string;
    let content: string;
    if (template) {
      ext = extname(template).substring(1);
      content = readFileSync(template).toString();
    } else {
      content = K8S_DEFAULT_CRON_DEFINITION;
      ext = "yaml";
    }
    mkdirSync(target, { recursive: true });
    const resources = {
      tag: image,
      serviceAccount,
      automountServiceAccountToken:
        automountServiceAccountToken ??
        usesPodToken([KubernetesStore, KubernetesOperator, KubernetesClusterService, KubeRunner])
    };
    const crons = CronService.resolveCrons();
    crons.forEach((cron: CronDefinition) => {
      // Copy so the shared annotation is not changed, its id must stay stable for `cron run`
      const exported = { ...cron, cronId: CronService.getExportId(cron) };
      const filename = join(target, templateVariables(filenameTemplate, { ...exported, ext }));
      this.log("DEBUG", `Exporting ${filename} cron with ${cron.toString()}`);
      writeFileSync(filename, CronReplace(content, exported as CronDefinition, { resources }));
    });
    // The count is logged, not returned: a command result is its exit code
    this.log("INFO", `Exported ${crons.length} crons`);
  }
}

export { KubernetesCronExporter };
