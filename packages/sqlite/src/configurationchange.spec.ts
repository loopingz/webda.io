import { suite, test } from "@webda/test";
import * as assert from "assert";
import SQLitePubSubService, { SQLitePubSubParameters } from "./sqlitepubsub.service.js";
import SQLiteQueueService, { SQLiteQueueParameters } from "./sqlitequeue.service.js";
import { SQLiteStore, SQLiteStoreParameters } from "./sqlitestore.service.js";

/**
 * @param type - a service
 * @param params - its parameters
 * @returns the parameters that a change of configuration does not apply
 */
const start = (type: any, params: any): string[] => new type("Test", params).getStartParameters();

@suite
class SQLiteConfigurationChangeTest {
  @test
  whatWaitsForTheNextStart() {
    assert.deepStrictEqual(start(SQLitePubSubService, new SQLitePubSubParameters()), [
      "database",
      "persistence",
      "busyTimeout",
      "pragmas"
    ]);
    assert.deepStrictEqual(start(SQLiteQueueService, new SQLiteQueueParameters()), [
      "database",
      "persistence",
      "busyTimeout",
      "pragmas"
    ]);
    assert.deepStrictEqual(start(SQLiteStore, new SQLiteStoreParameters()), [
      "models",
      "strict",
      "database",
      "persistence",
      "busyTimeout",
      "pragmas"
    ]);
  }
}
