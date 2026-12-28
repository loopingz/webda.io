import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "../test/parameterchanges.js";
import { AuditService } from "../services/audit.model.js";
import { BinaryService } from "../services/binary.service.js";
import { ClientCertificateFilter } from "../services/clientcertificatefilter.service.js";
import { ConfigurationService } from "../configurations/configuration.service.js";
import { ConsoleLoggerService } from "../loggers/console.service.js";
import { CookieSessionManager } from "../session/manager.model.js";
import { CryptoService } from "../services/cryptoservice.service.js";
import { DomainService } from "../services/domainservice.service.js";
import { FeatureFlagsService } from "../services/featureflags.service.js";
import { FileLoggerService } from "../loggers/file.service.js";
import { HttpServer } from "../services/httpserver.service.js";
import { MemoryLoggerService } from "../loggers/memory.service.js";
import { MemoryQueue } from "../queues/memoryqueue.service.js";
import { MemoryStore } from "../stores/memory.service.js";
import { MigrationStore } from "../stores/migrationstore.service.js";
import MultiNotificationService from "../services/notificationservice.service.js";
import { OperationIdTransport } from "../rest/operationstransport.service.js";
import { PrometheusService } from "../services/prometheus.service.js";
import { RESTOperationsTransport } from "../rest/restoperationstransport.service.js";
import { RelationIntegrity } from "../services/relationintegrity.service.js";
import { ResourceService } from "../services/resource.service.js";
import { Router } from "../rest/router.service.js";
import { StoreClusterService } from "../services/storecluster.service.js";
import { TokenService } from "../services/token.service.js";

@suite
class CoreParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      ["Webda/AuditService", AuditService, [], ["exposeReadOperations"]],
      ["Webda/Binary", BinaryService, [], ["models"]],
      ["Webda/ClientCertificateFilter", ClientCertificateFilter, [], []],
      ["Webda/ConfigurationService", ConfigurationService, [], ["checkInterval", "default", "source", "sources"]],
      ["Webda/ConsoleLogger", ConsoleLoggerService, ["logLevel", "format"], []],
      ["Webda/CookieSessionManager", CookieSessionManager, [], []],
      [
        "Webda/CryptoService",
        CryptoService,
        [],
        ["autoCreate", "keysEncrypter", "keysFile", "keysMigration", "keysRefresh", "url"]
      ],
      [
        "Webda/DomainService",
        DomainService,
        ["models", "nameTransfomer", "operationNaming", "operations", "queryMethod"],
        []
      ],
      ["Webda/FeatureFlags", FeatureFlagsService, [], []],
      ["Webda/FileLogger", FileLoggerService, ["logLevel", "file", "sizeLimit", "format"], ["mode"]],
      [
        "Webda/HttpServer",
        HttpServer,
        [
          "port",
          "key",
          "cert",
          "autoTls",
          "http2",
          "h2c",
          "maxConcurrentStreams",
          "clientCa",
          "clientCrl",
          "clientAuth",
          "onUnhandledRejection"
        ],
        []
      ],
      ["Webda/MemoryLogger", MemoryLoggerService, ["logLevel", "limit"], []],
      ["Webda/MemoryQueue", MemoryQueue, [], ["maxConsumers"]],
      [
        "Webda/MemoryStore",
        MemoryStore,
        ["models", "strict", "persistence"],
        ["aggregationFallback", "maxGroups", "noCache"]
      ],
      [
        "Webda/MigrationStore",
        MigrationStore,
        ["models", "strict", "source", "target"],
        ["aggregationFallback", "autoStart", "explicitModels", "maxGroups", "noCache"]
      ],
      ["Webda/MultiNotificationService", MultiNotificationService, [], ["senders"]],
      ["Webda/OperationsTransport", OperationIdTransport, [], ["url"]],
      [
        "Webda/PrometheusService",
        PrometheusService,
        [],
        ["bind", "includeNodeMetrics", "includeRequestMetrics", "labels", "portNumber", "prefix", "url"]
      ],
      [
        "Webda/RESTOperationsTransport",
        RESTOperationsTransport,
        ["operations"],
        ["exposeOpenAPI", "nameTransformer", "queryMethod", "swaggerVersion", "url"]
      ],
      ["Webda/RelationIntegrity", RelationIntegrity, [], ["enabled"]],
      ["Webda/ResourceService", ResourceService, [], ["folder", "rootRedirect", "url"]],
      ["Webda/Router", Router, ["aliases"], ["overrideWarning"]],
      [
        "Webda/StoreClusterService",
        StoreClusterService,
        [],
        ["instanceId", "leaseDuration", "leaseName", "renewInterval"]
      ],
      ["Webda/TokenService", TokenService, [], []]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
