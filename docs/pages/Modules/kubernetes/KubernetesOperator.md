# Kubernetes Operator

`KubernetesOperator` reconciles models stored in a [Kubernetes store](./KubernetesStore.md), like a Kubernetes
controller: when an object's spec changes, it calls its `reconcile()` method and reports the result in its status.

import ReferenceDiagram from "@site/src/components/ReferenceDiagram";

<ReferenceDiagram id="kubernetes-operator" />

## Model

```typescript
import { UuidModel } from "@webda/models";
import type { Reconcilable } from "@webda/kubernetes";

export class Tenant extends UuidModel implements Reconcilable {
  name!: string;
  ready?: boolean;

  async reconcile() {
    // e.g. provision a database, a namespace...
    await (this as Tenant).patch({ ready: true });
    // optional: reconcile again later
    return { requeueAfter: 60_000 };
  }

  async finalize() {
    // clean up before the object is deleted (needs the finalizer parameter)
  }
}
```

The CustomResourceDefinition of a model with a `reconcile` method gets a status subresource holding `webdaModel`,
`observedGeneration` and `conditions`.

## Configuration

```json title="webda.config.json"
{
  "services": {
    "tenantStore": {
      "type": "Webda/KubernetesStore",
      "group": "myapp.example.com",
      "models": ["MyApp/Tenant"],
      "statusFields": { "MyApp/Tenant": ["ready"] }
    },
    "tenantOperator": {
      "type": "Webda/KubernetesOperator",
      "models": ["MyApp/Tenant"],
      "finalizer": "myapp.example.com/finalizer"
    }
  }
}
```

Run it with `webda kubernetes operator`, or set `autoStart: true` to start it with the application.

| Parameter                           | Default                         | Description                                                       |
| ----------------------------------- | ------------------------------- | ----------------------------------------------------------------- |
| `models`                            | required                        | Models to reconcile, stored in a `KubernetesStore`                |
| `concurrency`                       | `1`                             | Objects of a model reconciled at the same time                    |
| `resyncPeriod`                      | `300000`                        | Milliseconds between two reconciliations of every object          |
| `maxBackoff`                        | `300000`                        | Maximum milliseconds before retrying a failed object              |
| `finalizer`                         | none                            | Finalizer added to the objects: `finalize()` runs before deletion |
| `leaderElection`                    | `true`                          | Only the replica holding the Lease reconciles                     |
| `leaseName`                         | `webda-operator-<service name>` | Name of the `coordination.k8s.io` Lease                           |
| `leaseNamespace`                    | namespace of the first store    | Namespace of the Lease                                            |
| `leaseDuration`, `leaseRetryPeriod` | `15000`, `5000`                 | Validity of the Lease and period of its renewal                   |
| `autoStart`                         | `false`                         | Start at init                                                     |
| `maxRetries`                        | `5`                             | Attempts of a status or finalizer write on conflicts              |
| `config`, `context`                 | in-cluster, else kubeconfig     | Access to the cluster for the Lease, as for the [store](./KubernetesStore.md) |
| `timeout`                           | `10000`                         | Milliseconds before a request to the Kubernetes API is aborted    |

## Behavior

- `reconcile()` runs when an object is added or its spec changes (`metadata.generation`), on resync, after a failure
  (exponential backoff from one second to `maxBackoff`) and after the `requeueAfter` it returned.
- Status-only changes, the operator's own status writes included, are not reconciled: a `reconcile()` updating the
  status fields of its object does not loop. A spec change made by `reconcile()` is reconciled again.
- The status gets `observedGeneration` and a `Ready` condition: `True` with reason `Reconciled`, or `False` with reason
  `ReconcileError`. After a restart, objects reconciled successfully at their generation are not
  reconciled again until the next resync.
- A resource is read as the input of a user. Its `spec` is checked with the input schema of the model before
  `reconcile()`: an invalid one is not reconciled until it is corrected, `Ready` is `False` with reason
  `InvalidResource` and what is wrong. The fields it [cannot give](./KubernetesStore.md#who-writes-what) are ignored and
  named in the condition `FieldsAccepted`. `finalize()` runs on an invalid resource too.
- A resource that an earlier version reconciled, with server fields only in its `spec`, is neither reconciled nor finalized
  before they are copied in the `status`: `Ready` is `False` with reason `NotMigrated`. Remove them from the
  `spec` if the application did not write them, else set `serverFieldsFromSpec` on the store: the operator copies them. See the [migration](../../Migration/Migration.md#fields-only-the-application-writes).
- The text of an error is only written in the status when it is made for the user: a `WebdaError.HttpError` with a 4xx
  status (`throw new WebdaError.BadRequest("The plan does not exist")`) or a missing object. For any other one, the
  message is `Internal error, see the log of the operator with the identifier <id>`, and the log has the error with this
  identifier. An error in `finalize()` is reported the same way with the reason `FinalizeError`, and tried again.
- The model of a resource is the one its `webda.io/model` annotation names when the operator first sees it (the model of
  the definition without annotation). It is recorded in `status.webdaModel`; changing the annotation afterwards sets the
  condition `ModelAccepted` to `False` (`ModelChanged`) and the object is still reconciled as its first model.
- An object that has the finalizer is always finalized, whatever its annotation says when it is deleted. Use a finalizer
  name of its own for each operator.
- A resource naming a model the definition does not hold is not reconciled, and says it: `Ready` is `False` with reason
  `UnknownModel` until the annotation is corrected.
- With leader election, a replica that cannot renew the Lease stops reconciling at once; the Lease is released on stop
  so another replica takes over without waiting for its expiry.
- Metrics: `reconcile_total{model,result}`, `reconcile_duration_seconds{model}`, `queue_depth{model}`.

`webda kubernetes rbac export` writes the rights it needs: on the resources and their status (from the stores) and on
its Lease only, by name.
