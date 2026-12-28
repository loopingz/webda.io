/**
 * A definition and a resource as the code before the server fields moved to the status wrote them: `_externalId` is
 * `@readOnly`, set by `reconcile()`
 */
export const FORMER = {
  crd: {
    apiVersion: "apiextensions.k8s.io/v1",
    kind: "CustomResourceDefinition",
    metadata: {
      name: "sites.test.webda.io",
      annotations: {
        "webda.io/model": "Test/Site"
      }
    },
    spec: {
      group: "test.webda.io",
      scope: "Namespaced",
      names: {
        kind: "Site",
        listKind: "SiteList",
        plural: "sites",
        singular: "site"
      },
      versions: [
        {
          name: "v1",
          served: true,
          storage: true,
          schema: {
            openAPIV3Schema: {
              type: "object",
              properties: {
                spec: {
                  type: "object",
                  properties: {
                    name: {
                      type: "string"
                    },
                    _externalId: {
                      type: "string"
                    }
                  },
                  required: ["name"]
                },
                status: {
                  type: "object",
                  properties: {
                    observedGeneration: {
                      type: "integer",
                      description: "Generation of the spec last reconciled"
                    },
                    conditions: {
                      type: "array",
                      description: "Conditions of the resource",
                      items: {
                        type: "object",
                        required: ["type", "status"],
                        properties: {
                          type: {
                            type: "string"
                          },
                          status: {
                            type: "string",
                            enum: ["True", "False", "Unknown"]
                          },
                          reason: {
                            type: "string"
                          },
                          message: {
                            type: "string"
                          },
                          observedGeneration: {
                            type: "integer"
                          },
                          lastTransitionTime: {
                            type: "string",
                            format: "date-time"
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          subresources: {
            status: {}
          }
        }
      ]
    }
  },
  resource: {
    apiVersion: "test.webda.io/v1",
    kind: "Site",
    metadata: {
      name: "acme",
      labels: {
        "webda.io/model": "Test.Site"
      },
      annotations: {
        "webda.io/model": "Test/Site"
      },
      namespace: "default",
      uid: "uid-acme",
      generation: 2,
      creationTimestamp: "2026-12-28T15:17:40.530Z",
      resourceVersion: "5",
      finalizers: ["test.webda.io/finalizer"]
    },
    spec: {
      name: "Acme",
      _externalId: "ext-1"
    },
    status: {
      observedGeneration: 2,
      conditions: [
        {
          type: "Ready",
          status: "True",
          reason: "Reconciled",
          observedGeneration: 2,
          lastTransitionTime: "2026-12-28T15:17:40.580Z"
        }
      ]
    }
  }
};
