import { suite, test } from "@webda/test";
import * as assert from "assert";
import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { useRouter, useService } from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { GraphQLService } from "./graphql.service.js";

/**
 * @param check - condition to wait for
 */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i++) await new Promise(r => setTimeout(r, 10));
  if (!check()) throw new Error("timed out");
}

@suite
class WebSocketErrorsTest extends WebdaApplicationTest {
  getTestConfiguration(): any {
    return {
      services: {
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        GraphQL: { type: "Webda/GraphQLService" }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/GraphQLService", GraphQLService);
    app.addModda("Webda/HttpServer", HttpServer);
  }

  /**
   * Run with a started server, and collect what would have stopped the process
   * @param run - the test, given the port
   * @returns the messages of the uncaught exceptions
   */
  async uncaught(run: (port: number) => Promise<void>): Promise<string[]> {
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    await until(() => http.server?.listening);
    const errors: string[] = [];
    const previous = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    const collect = (err: Error) => errors.push(err.message);
    process.on("uncaughtException", collect);
    try {
      await run(http.server.address().port);
      await new Promise(r => setTimeout(r, 50));
    } finally {
      process.off("uncaughtException", collect);
      previous.forEach(listener => process.on("uncaughtException", listener));
      await http.stop();
    }
    return errors;
  }

  /**
   * Send the upgrade request of a GraphQL WebSocket
   * @param port - of the server
   * @returns the raw socket
   */
  async upgrade(port: number): Promise<Socket> {
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => {});
    await once(socket, "connect");
    socket.write(
      [
        "GET /graphql HTTP/1.1",
        "Host: localhost",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${Buffer.alloc(16).toString("base64")}`,
        "Sec-WebSocket-Protocol: graphql-transport-ws",
        "\r\n"
      ].join("\r\n")
    );
    return socket;
  }

  @test
  async malformedFramesOnlyCloseTheirSocket() {
    const codes: number[] = [];
    const errors = await this.uncaught(async port => {
      const frames = [
        // Reserved bits
        [0xf1, 0x80, 0, 0, 0, 0],
        // Text that is not UTF-8
        [0x81, 0x82, 0, 0, 0, 0, 0xc3, 0x28]
      ];
      for (const frame of frames) {
        const socket = await this.upgrade(port);
        const [answer] = await once(socket, "data");
        assert.match(String(answer), /^HTTP\/1\.1 101 /);
        const closed = once(socket, "data");
        socket.write(Buffer.from(frame));
        const [close] = await closed;
        codes.push(close.readUInt16BE(2));
        socket.destroy();
      }
    });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(codes, [1002, 1007]);
  }

  @test
  async aConnectionResetDuringTheUpgradeIsIgnored() {
    let checking = false;
    let reset = false;
    useRouter().registerRequestFilter({
      checkRequest: async () => {
        checking = true;
        await until(() => reset);
        return true;
      }
    });
    const errors = await this.uncaught(async port => {
      const socket = await this.upgrade(port);
      await until(() => checking);
      socket.resetAndDestroy();
      await new Promise(r => setTimeout(r, 100));
      reset = true;
    });
    assert.ok(checking);
    assert.deepStrictEqual(errors, []);
  }
}
