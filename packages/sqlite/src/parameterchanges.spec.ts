import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test";
import SQLitePubSubService from "./sqlitepubsub.service.js";
import SQLiteQueueService from "./sqlitequeue.service.js";
import { SQLiteRelationalStore } from "./sqliterelationalstore.service.js";
import { SQLiteStore } from "./sqlitestore.service.js";

@suite
class SqliteParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      [
        "Webda/SQLitePubSub",
        SQLitePubSubService,
        ["database", "persistence", "busyTimeout", "pragmas"],
        ["autoCreateTable", "batchSize", "channel", "pollInterval", "retention", "table"]
      ],
      [
        "Webda/SQLiteQueue",
        SQLiteQueueService,
        ["database", "persistence", "busyTimeout", "pragmas"],
        ["autoCreateTable", "batchSize", "maxConsumers", "table", "visibilityTimeout", "waitTime"]
      ],
      [
        "Webda/SQLiteRelationalStore",
        SQLiteRelationalStore,
        ["models", "strict", "database", "persistence", "busyTimeout", "pragmas"],
        [
          "aggregationFallback",
          "allowIncompatible",
          "appVersion",
          "autoCreateTable",
          "columnNaming",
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
          "versionHeartbeat",
          "versionTtl"
        ]
      ],
      [
        "Webda/SQLiteStore",
        SQLiteStore,
        ["models", "strict", "database", "persistence", "busyTimeout", "pragmas"],
        ["aggregationFallback", "autoCreateTable", "maxGroups", "noCache", "table", "tables", "transaction"]
      ]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
