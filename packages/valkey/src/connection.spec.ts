import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Cluster, Valkey } from "iovalkey";
import { closeValkey, connectValkey, requireValkey } from "./connection.js";

const URL = process.env.VALKEY_URL ?? "valkey://localhost:6379";

@suite
class ValkeyConnectionTest {
  @test
  async serverOrCluster() {
    const errors: Error[] = [];
    const client = connectValkey({ url: URL }, err => errors.push(err));
    assert.ok(client instanceof Valkey);
    assert.strictEqual(await client.ping(), "PONG");
    client.emit("error", new Error("lost"));
    assert.strictEqual(errors.length, 1);
    await closeValkey(client);
    for (let i = 0; i < 100 && client.status !== "end"; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.strictEqual(client.status, "end");
    // Already closed, or never opened
    await closeValkey(client);
    await closeValkey(undefined);

    // The nodes of a cluster are found from one of them: not connected here
    const cluster = connectValkey(
      { url: "valkeys://localhost:1", cluster: true, options: { lazyConnect: true } },
      () => {}
    );
    assert.ok(cluster instanceof Cluster);
    cluster.disconnect();
  }

  @test
  async closesWithoutAnAnswer() {
    const client = connectValkey({ url: URL }, () => {});
    await client.ping();
    let disconnected = false;
    client.quit = async () => {
      throw new Error("no answer");
    };
    const disconnect = client.disconnect.bind(client);
    client.disconnect = () => {
      disconnected = true;
      disconnect();
    };
    await closeValkey(client);
    assert.ok(disconnected);
    assert.throws(() => requireValkey(undefined), /Valkey service is not connected/);
    assert.strictEqual(requireValkey(client), client);
  }
}
