import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test";
import PostgresPubSubService from "./postgrespubsub.service.js";
import PostgresQueueService from "./postgresqueue.service.js";
import { PostgresRelationalStore } from "./postgresrelationalstore.service.js";
import { PostgresStore } from "./postgresstore.service.js";

@suite
class PostgresParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      [
        "Webda/PostgresPubSub",
        PostgresPubSubService,
        ["postgresqlServer", "channel"],
        ["heartbeatInterval", "publishTimeout", "reconnectDelay"]
      ],
      [
        "Webda/PostgresQueue",
        PostgresQueueService,
        ["postgresqlServer", "usePool"],
        [
          "autoCreateTable",
          "batchSize",
          "heartbeatInterval",
          "maxConsumers",
          "notify",
          "reconnectDelay",
          "table",
          "visibilityTimeout",
          "waitTimeout"
        ]
      ],
      [
        "Webda/PostgresRelationalStore",
        PostgresRelationalStore,
        ["models", "strict", "postgresqlServer", "usePool"],
        [
          "aggregationFallback",
          "allowIncompatible",
          "appVersion",
          "autoCreateTable",
          "columnNaming",
          "database",
          "extraColumn",
          "foreignKeys",
          "foreignKeysToJsonb",
          "maxGroups",
          "noCache",
          "numericAsDecimal",
          "schemaSync",
          "table",
          "tables",
          "transaction",
          "transactionIsolation",
          "versionHeartbeat",
          "versionTtl",
          "viewPrefix",
          "viewSchema",
          "views"
        ]
      ],
      [
        "Webda/PostgresStore",
        PostgresStore,
        ["models", "strict", "postgresqlServer", "usePool"],
        [
          "aggregationFallback",
          "autoCreateTable",
          "database",
          "maxGroups",
          "noCache",
          "table",
          "tables",
          "transaction",
          "transactionIsolation",
          "viewPrefix",
          "viewSchema",
          "views"
        ]
      ]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
