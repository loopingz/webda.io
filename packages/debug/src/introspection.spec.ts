import { suite, test } from "@webda/test";
import { FileUtils } from "@webda/utils";
import * as assert from "assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import {
  getModels,
  getModel,
  getServices,
  getOperations,
  getRoutes,
  getConfig,
  getAppInfo,
  computeInheritance
} from "./introspection.js";

// ---------------------------------------------------------------------------
// Mock data
// ---------------------------------------------------------------------------

const mockTestMethod = function testMethod() {
  return "hello";
};

const mockModelClass = {
  name: "Task",
  prototype: {
    directMethod: mockTestMethod
  },
  Metadata: {
    Identifier: "MyApp/Task",
    Plural: "Tasks",
    Actions: { create: {}, get: {}, delete: {} },
    Relations: { links: [], queries: [], maps: [], binaries: [] }
  }
};

const mockModels = {
  "MyApp/Task": mockModelClass
};

const mockServices = {
  Router: {
    getName: () => "Router",
    getState: () => "running",
    parameters: { type: "Webda/Router" },
    getCapabilities: () => ({ router: {} }),
    metrics: {}
  },
  Store: {
    getName: () => "Store",
    getState: () => "running",
    parameters: { type: "MemoryStore" },
    getCapabilities: () => ({}),
    metrics: {
      operations_total: {
        name: "webda_store_operations_total",
        help: "Total operations",
        constructor: { name: "Counter" },
        labelNames: ["method", "service"],
        hashMap: { "": { value: 42, labels: {} } }
      }
    }
  }
};

const mockOperations = {
  "Task.Create": { input: "MyApp/Task", output: "MyApp/Task", service: "DomainService", method: "modelCreate" },
  "Task.Get": { output: "MyApp/Task", parameters: "uuidRequest", service: "DomainService", method: "modelGet" },
  "Task.Update": { input: "MyApp/Task", output: "MyApp/Task", service: "DomainService", method: "modelUpdate" },
  "Task.Patch": { input: "MyApp/Task", output: "MyApp/Task", service: "DomainService", method: "modelPatch" },
  "Task.Publish": {
    input: "void",
    output: "void",
    service: "DomainService",
    method: "modelAction",
    context: {
      action: { name: "publish" },
      model: { prototype: { publish: mockTestMethod }, getIdentifier: () => "MyApp/Task" }
    }
  }
};

const mockRoutes = {
  "/tasks": [
    { methods: ["POST"], executor: "RESTOperationsTransport", openapi: { post: { operationId: "Task.Create" } } }
  ],
  "/tasks/{uuid}": [
    { methods: ["GET"], executor: "RESTOperationsTransport", openapi: { get: { operationId: "Task.Get" } } },
    // One route serves both verbs, each with its own operation
    {
      methods: ["PUT", "PATCH"],
      executor: "RESTOperationsTransport",
      openapi: { put: { operationId: "Task.Update" }, patch: { operationId: "Task.Patch" } }
    }
  ]
};

const mockConfig = {
  services: { Router: { type: "Webda/Router", token: "plain-token", port: 1 } },
  parameters: { apiUrl: "http://localhost:18080" }
};

let mockRunningConfig: Record<string, any> | undefined = mockConfig.services;

const mockPackageDescription = { name: "@webda/test", version: "1.0.0" };

let mockProjectInfo: Record<string, any> | undefined = {
  name: "@webda/test",
  version: "1.0.0",
  git: { branch: "main" }
};

let mockGetModelStore: (model: any) => any = () => ({
  getName: () => "Store",
  constructor: { name: "MemoryStore" }
});

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock("@webda/core", async importOriginal => ({
  ...(await importOriginal<typeof import("@webda/core")>()),
  useApplication: () => ({
    getModels: () => mockModels,
    getModel: (name: string) => (mockModels as any)[name],
    getConfiguration: () => mockConfig,
    getProjectInfo: () => mockProjectInfo,
    getPackageDescription: () => mockPackageDescription,
    getSchema: (type: string) =>
      type === "Webda/Router"
        ? {
            properties: { token: { type: "string", "x-webda-secret": true } },
            "x-webda-secret": ["jwt.key", "clients.secret"]
          }
        : undefined,
    completeNamespace: (name: string) => (name.includes("/") ? name : `Webda/${name}`)
  }),
  useCore: () => ({
    getConfiguration: () => mockRunningConfig,
    getServices: () => mockServices,
    getModelStore: (model: any) => mockGetModelStore(model),
    getService: (name: string) => {
      if (name === "DomainService")
        return {
          modelCreate: function modelCreate() {},
          modelGet: function modelGet() {},
          modelAction: function modelAction() {}
        };
      return undefined;
    }
  }),
  useRouter: () => ({
    getRoutes: () => mockRoutes
  }),
  listFullOperations: () => mockOperations,
  useModelMetadata: (model: any) => model?.Metadata
}));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

@suite
class GetModelsTest {
  @test
  returnsAnArrayWithOneEntryPerRegisteredModel() {
    const models = getModels();
    assert.strictEqual(models.length, 1);
  }

  @test
  mapsIdentifierFromMetadata() {
    const [task] = getModels();
    assert.strictEqual(task.id, "MyApp/Task");
  }

  @test
  mapsPluralFromMetadata() {
    const [task] = getModels();
    assert.strictEqual(task.plural, "Tasks");
  }

  @test
  mapsActionNamesFromMetadata() {
    const [task] = getModels();
    assert.ok(task.actions.includes("create"));
    assert.ok(task.actions.includes("get"));
    assert.ok(task.actions.includes("delete"));
    assert.strictEqual(task.actions.length, 3);
  }

  @test
  mapsRelationsFromMetadata() {
    const [task] = getModels();
    assert.deepStrictEqual(task.relations, { links: [], queries: [], maps: [], binaries: [] });
  }

  @test
  includesTheRawMetadataObject() {
    const [task] = getModels();
    assert.strictEqual(task.metadata, mockModelClass.Metadata);
  }

  @test
  exposesInheritanceComputedFromTheClasses() {
    const [task] = getModels();
    assert.deepStrictEqual(task.ancestors, []);
    assert.deepStrictEqual(task.subclasses, []);
  }
}

@suite
class ComputeInheritanceTest {
  @test
  walksThePrototypeChainOfRegisteredModels() {
    class Core {}
    class Owner extends Core {}
    class Unregistered extends Owner {}
    class Post extends Unregistered {}
    class Draft extends Post {}
    class Tag extends Core {}
    const result = computeInheritance({
      "Webda/CoreModel": Core,
      "Webda/OwnerModel": Owner,
      "App/Post": Post,
      "App/Draft": Draft,
      "App/Tag": Tag
    });
    assert.deepStrictEqual(result["App/Draft"], {
      ancestors: ["App/Post", "Webda/OwnerModel", "Webda/CoreModel"],
      subclasses: []
    });
    assert.deepStrictEqual(result["App/Post"], {
      ancestors: ["Webda/OwnerModel", "Webda/CoreModel"],
      subclasses: ["App/Draft"]
    });
    assert.deepStrictEqual(result["Webda/CoreModel"], { ancestors: [], subclasses: ["Webda/OwnerModel", "App/Tag"] });
    assert.deepStrictEqual(result["App/Tag"].ancestors, ["Webda/CoreModel"]);
  }

  @test
  toleratesPlainObjectsAndNulls() {
    const result = computeInheritance({ "A/B": {}, "A/C": null });
    assert.deepStrictEqual(result["A/B"], { ancestors: [], subclasses: [] });
    assert.deepStrictEqual(result["A/C"], { ancestors: [], subclasses: [] });
  }
}

@suite
class GetModelTest {
  @test
  returnsTheMatchingModelByIdentifier() {
    const model = getModel("MyApp/Task");
    assert.ok(model !== undefined);
    assert.strictEqual(model!.id, "MyApp/Task");
  }

  @test
  returnsUndefinedForAnUnknownIdentifier() {
    assert.strictEqual(getModel("Unknown"), undefined);
  }
}

@suite
class GetServicesTest {
  @test
  returnsAnEntryForEachNonNullService() {
    const services = getServices();
    assert.strictEqual(services.length, 2);
  }

  @test
  includesServiceName() {
    const names = getServices().map(s => s.name);
    assert.ok(names.includes("Router"));
    assert.ok(names.includes("Store"));
  }

  @test
  includesServiceTypeFromParameters() {
    const router = getServices().find(s => s.name === "Router");
    assert.strictEqual(router!.type, "Webda/Router");
  }

  @test
  includesServiceState() {
    const services = getServices();
    services.forEach(s => assert.strictEqual(s.state, "running"));
  }

  @test
  includesServiceCapabilities() {
    const router = getServices().find(s => s.name === "Router");
    assert.deepStrictEqual(router!.capabilities, { router: {} });

    const store = getServices().find(s => s.name === "Store");
    assert.deepStrictEqual(store!.capabilities, {});
  }
}

@suite
class SecretsTest {
  @test
  areMasked() {
    const expected = { type: "Webda/Router", token: "********", port: 1 };
    assert.deepStrictEqual(getConfig().services.Router, expected);
    assert.deepStrictEqual(getServices().find(s => s.name === "Router")!.configuration, expected);
    // The running configuration keeps its values
    assert.strictEqual(mockConfig.services.Router.token, "plain-token");
  }

  @test
  areMaskedInAYAMLConfiguration() {
    const folder = mkdtempSync(join(tmpdir(), "webda-introspection-"));
    try {
      const file = join(folder, "webda.config.yaml");
      writeFileSync(
        file,
        `Router:
  type: Webda/Router
  jwt:
    key: plain-key
    alg: HS256
  clients:
    - id: a
      secret: plain-secret
`
      );
      // As Core does: the configuration of a service is copied, its nested maps are the ones of the document
      mockRunningConfig = { Router: { ...FileUtils.load(file).Router } };
      assert.deepStrictEqual(getServices().find(s => s.name === "Router")!.configuration, {
        type: "Webda/Router",
        jwt: { key: "********", alg: "HS256" },
        clients: [{ id: "a", secret: "********" }]
      });
    } finally {
      mockRunningConfig = mockConfig.services;
      rmSync(folder, { recursive: true, force: true });
    }
  }

  @test
  toleratesACoreWithoutConfiguration() {
    mockRunningConfig = undefined;
    try {
      assert.deepStrictEqual(getServices()[0].configuration, {});
    } finally {
      mockRunningConfig = mockConfig.services;
    }
  }
}

@suite
class GetOperationsTest {
  @test
  returnsAnEntryForEachOperation() {
    const ops = getOperations();
    assert.strictEqual(ops.length, 5);
  }

  @test
  eachOperationHasAnIdField() {
    const ops = getOperations();
    const ids = ops.map(o => o.id);
    assert.ok(ids.includes("Task.Create"));
    assert.ok(ids.includes("Task.Get"));
  }

  @test
  preservesInputAndOutputFields() {
    const create = getOperations().find(o => o.id === "Task.Create");
    assert.strictEqual(create!.input, "MyApp/Task");
    assert.strictEqual(create!.output, "MyApp/Task");
  }

  @test
  preservesParametersFieldWhenPresent() {
    const get = getOperations().find(o => o.id === "Task.Get");
    assert.strictEqual(get!.parameters, "uuidRequest");
  }

  @test
  resolvesRestUrlFromRouterOpenapi() {
    const create = getOperations().find(o => o.id === "Task.Create")!;
    assert.ok(create.rest, "Task.Create should have rest info");
    assert.strictEqual(create.rest.url, "/tasks");
  }

  @test
  resolvesUrlAndMethodPerVerbOnSharedRoute() {
    const update = getOperations().find(o => o.id === "Task.Update")!;
    const patch = getOperations().find(o => o.id === "Task.Patch")!;
    assert.deepStrictEqual(
      { url: update.rest?.url, method: update.rest?.method },
      { url: "/tasks/{uuid}", method: "put" }
    );
    assert.deepStrictEqual(
      { url: patch.rest?.url, method: patch.rest?.method },
      { url: "/tasks/{uuid}", method: "patch" }
    );
  }

  @test
  resolvesImplementorForServiceOperations() {
    const create = getOperations().find(o => o.id === "Task.Create")!;
    assert.ok(create.implementor, "Task.Create should have implementor");
    assert.strictEqual(create.implementor.type, "service");
    assert.strictEqual(create.implementor.name, "DomainService");
    assert.strictEqual(create.implementor.method, "modelCreate");
  }

  @test
  resolvesModelActionFromPrototype() {
    const publish = getOperations().find(o => o.id === "Task.Publish")!;
    assert.ok(publish.implementor, "Task.Publish should have implementor");
    assert.strictEqual(publish.implementor.type, "model");
    assert.strictEqual(publish.implementor.name, "MyApp/Task");
    assert.strictEqual(publish.implementor.method, "publish");
    assert.ok(publish.implementor.code, "Should include method source code");
  }

  @test
  resolvesDirectModelOperationImplementor() {
    (mockOperations as any)["Task.Direct"] = {
      input: "void",
      output: "void",
      model: "MyApp/Task",
      method: "directMethod"
    };
    try {
      const direct = getOperations().find(o => o.id === "Task.Direct")!;
      assert.strictEqual(direct.implementor?.type, "model");
      assert.strictEqual(direct.implementor?.method, "directMethod");
      assert.ok(direct.implementor?.code?.includes("hello"));
    } finally {
      delete (mockOperations as any)["Task.Direct"];
    }
  }

  @test
  stripsInternalFieldsFromOutput() {
    const ops = getOperations();
    for (const op of ops) {
      assert.strictEqual((op as any).service, undefined, `${op.id} should not expose service`);
      assert.strictEqual((op as any).model, undefined, `${op.id} should not expose model`);
      assert.strictEqual((op as any).context, undefined, `${op.id} should not expose context`);
    }
  }
}

@suite
class GetServicesMetricsTest {
  @test
  includesMetricsForServicesWithMetrics() {
    const store = getServices().find(s => s.name === "Store")!;
    assert.ok(store.metrics, "Store should have metrics");
    assert.strictEqual(store.metrics.length, 1);
    const m = store.metrics[0];
    assert.strictEqual(m.name, "operations_total");
    assert.strictEqual(m.fullName, "webda_store_operations_total");
    assert.strictEqual(m.type, "counter");
    assert.strictEqual(m.help, "Total operations");
  }

  @test
  includesMetricValues() {
    const store = getServices().find(s => s.name === "Store")!;
    const m = store.metrics[0];
    assert.ok(m.values, "Should have values");
    assert.strictEqual(m.values.length, 1);
    assert.strictEqual(m.values[0].value, 42);
  }

  @test
  omitsMetricsForServicesWithoutMetrics() {
    const router = getServices().find(s => s.name === "Router")!;
    assert.strictEqual(router.metrics, undefined);
  }
}

@suite
class GetRoutesTest {
  @test
  returnsOneEntryPerRouteInfoObject() {
    const routes = getRoutes();
    assert.strictEqual(routes.length, 3);
  }

  @test
  includesPathForEachEntry() {
    const paths = getRoutes().map(r => r.path);
    assert.ok(paths.includes("/tasks"));
    assert.ok(paths.includes("/tasks/{uuid}"));
  }

  @test
  includesMethodsArray() {
    const tasks = getRoutes().find(r => r.path === "/tasks") as any;
    assert.deepStrictEqual(tasks!.methods, ["POST"]);
  }

  @test
  includesExecutorName() {
    const routes = getRoutes();
    routes.forEach(r => assert.strictEqual(r.executor, "RESTOperationsTransport"));
  }
}

@suite
class GetConfigTest {
  @test
  returnsTheApplicationConfiguration() {
    const config = getConfig();
    assert.deepStrictEqual(config.parameters, mockConfig.parameters);
    assert.deepStrictEqual(Object.keys(config.services), ["Router"]);
  }

  @test
  containsServicesAndParametersKeys() {
    const config = getConfig();
    assert.ok(config.services !== undefined);
    assert.ok(config.parameters !== undefined);
  }

  @test
  returnsCorrectParameterValues() {
    const config = getConfig();
    assert.strictEqual(config.parameters.apiUrl, "http://localhost:18080");
  }
}

@suite
class GetAppInfoTest {
  @test
  returnsProjectInfoWithWorkingDirectoryWhenGetProjectInfoReturnsData() {
    mockProjectInfo = { name: "@webda/test", version: "1.0.0", git: { branch: "main" } };
    const info = getAppInfo();
    assert.strictEqual(info.name, "@webda/test");
    assert.strictEqual(info.version, "1.0.0");
    assert.deepStrictEqual(info.git, { branch: "main" });
    assert.strictEqual(info.workingDirectory, process.cwd());
  }

  @test
  fallsBackToGetPackageDescriptionWhenGetProjectInfoReturnsUndefined() {
    mockProjectInfo = undefined;
    const info = getAppInfo();
    assert.deepStrictEqual(info.package, mockPackageDescription);
    assert.strictEqual(info.workingDirectory, process.cwd());
  }
}

/**
 * Run a check with extra entries in one of the mock registries, removing them afterwards
 * @param registry - the mock registry to extend
 * @param extra - the entries to add
 * @param check - the assertions
 */
function withExtra(registry: Record<string, any>, extra: Record<string, any>, check: () => void) {
  Object.assign(registry, extra);
  try {
    check();
  } finally {
    for (const key of Object.keys(extra)) delete registry[key];
  }
}

@suite
class IntrospectionFallbacksTest {
  @test
  modelWithoutMetadataOrStoreFallsBackToItsKey() {
    const previous = mockGetModelStore;
    mockGetModelStore = model => (model === mockModelClass ? previous(model) : undefined);
    try {
      withExtra(mockModels, { "MyApp/Bare": { name: "Bare" } }, () => {
        const bare = getModel("MyApp/Bare")!;
        assert.strictEqual(bare.plural, "MyApp/Bare");
        assert.deepStrictEqual(bare.actions, []);
        assert.deepStrictEqual(bare.relations, {});
        assert.strictEqual(bare.store, undefined);
        assert.strictEqual(bare.storeType, undefined);
        assert.strictEqual(bare.metadata, undefined);
        // The other models keep their store
        assert.strictEqual(getModel("MyApp/Task")!.store, "Store");
      });
    } finally {
      mockGetModelStore = previous;
    }
  }

  @test
  serviceWithoutTypeOrMetrics() {
    const base = { getState: () => "running", getCapabilities: () => ({}) };
    withExtra(
      mockServices,
      {
        Untyped: { ...base, parameters: {} },
        NoParameters: { ...base, metrics: "none" },
        Partial: {
          ...base,
          parameters: { type: "Custom" },
          metrics: {
            empty: null,
            scalar: 12,
            // No hashMap, label names or constructor name: a metric that never recorded anything
            bare: { name: "bare_total", help: "Bare", constructor: undefined }
          }
        }
      },
      () => {
        const services = getServices();
        const untyped = services.find(s => s.name === "Untyped")!;
        assert.strictEqual(untyped.type, "unknown");
        assert.strictEqual((untyped as any).metrics, undefined);
        const noParameters = services.find(s => s.name === "NoParameters")!;
        assert.strictEqual(noParameters.type, "unknown");
        assert.strictEqual((noParameters as any).metrics, undefined);
        const partial = services.find(s => s.name === "Partial")!;
        assert.strictEqual(partial.type, "Custom");
        assert.deepStrictEqual((partial as any).metrics, [
          { name: "bare", fullName: "bare_total", help: "Bare", type: "unknown", labelNames: [], values: [] }
        ]);
      }
    );
  }

  @test
  routesWithoutOpenapiOrOperationIdAreIgnored() {
    withExtra(
      mockRoutes,
      {
        "/raw": [
          { methods: ["GET"], executor: "Custom" },
          { methods: ["POST"], executor: "Custom", openapi: { post: { summary: "No operation" }, get: null } }
        ]
      },
      () => {
        const ops = getOperations();
        assert.strictEqual(ops.length, 5);
        assert.ok(ops.every(o => o.rest?.url !== "/raw"));
      }
    );
  }

  @test
  keepsTheDeclaredRestDefinition() {
    withExtra(
      mockRoutes,
      { "/declared": [{ methods: ["PUT"], executor: "X", openapi: { put: { operationId: "Task.Declared" } } }] },
      () => {
        withExtra(
          mockOperations,
          { "Task.Declared": { input: "void", output: "void", rest: { method: "post", summary: "Declared" } } },
          () => {
            const declared = getOperations().find(o => o.id === "Task.Declared")!;
            assert.deepStrictEqual(declared.rest, { method: "post", summary: "Declared", url: "/declared" });
            // Neither a service nor a model implements it
            assert.strictEqual(declared.implementor, undefined);
          }
        );
      }
    );
  }

  @test
  implementorFallbacks() {
    const oneLiner = () => 1;
    const blankLines = Object.assign(() => 2, { toString: () => "() =>\n\n  " });
    const named = { name: "Named", prototype: { run: oneLiner } };
    const anonymous = { prototype: { run: blankLines } };
    withExtra(mockModels, { "MyApp/Static": { name: "Static", staticMethod: oneLiner, notAMethod: 12 } }, () => {
      withExtra(
        mockOperations,
        {
          "Op.UnknownService": { input: "void", output: "void", service: "Missing", method: "run" },
          "Op.NoMethod": { input: "void", output: "void", service: "DomainService" },
          "Op.UnknownMethod": { input: "void", output: "void", service: "DomainService", method: "missing" },
          "Op.NamedModel": {
            input: "void",
            output: "void",
            service: "DomainService",
            method: "modelAction",
            context: { action: { name: "run" }, model: named }
          },
          "Op.AnonymousModel": {
            input: "void",
            output: "void",
            service: "DomainService",
            method: "modelAction",
            context: { action: { name: "run" }, model: anonymous }
          },
          "Op.Static": { input: "void", output: "void", model: "MyApp/Static", method: "staticMethod" },
          "Op.NotAMethod": { input: "void", output: "void", model: "MyApp/Static", method: "notAMethod" },
          "Op.UnknownModel": { input: "void", output: "void", model: "MyApp/Missing", method: "run" },
          "Op.ModelNoMethod": { input: "void", output: "void", model: "MyApp/Static" }
        },
        () => {
          const ops = Object.fromEntries(getOperations().map(o => [o.id, o.implementor]));
          assert.deepStrictEqual(ops["Op.UnknownService"], { type: "service", name: "Missing" });
          assert.deepStrictEqual(ops["Op.NoMethod"], { type: "service", name: "DomainService" });
          assert.deepStrictEqual(ops["Op.UnknownMethod"], { type: "service", name: "DomainService" });
          // The model class name, then the service name, stand in for a missing identifier
          assert.deepStrictEqual(ops["Op.NamedModel"], {
            type: "model",
            name: "Named",
            method: "run",
            code: "() => 1"
          });
          assert.deepStrictEqual(ops["Op.AnonymousModel"], {
            type: "model",
            name: "DomainService",
            method: "run",
            code: "() =>\n\n  "
          });
          assert.deepStrictEqual(ops["Op.Static"], {
            type: "model",
            name: "MyApp/Static",
            method: "staticMethod",
            code: "() => 1"
          });
          assert.deepStrictEqual(ops["Op.NotAMethod"], { type: "model", name: "MyApp/Static" });
          assert.deepStrictEqual(ops["Op.UnknownModel"], { type: "model", name: "MyApp/Missing" });
          assert.deepStrictEqual(ops["Op.ModelNoMethod"], { type: "model", name: "MyApp/Static" });
        }
      );
    });
  }
}
