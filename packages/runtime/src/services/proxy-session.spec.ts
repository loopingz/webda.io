import * as assert from "assert";
import { checkLiveSession, runWithInstanceStorage, Session, WebdaError } from "@webda/core";
import { Duplex } from "stream";
import { describe, it } from "vitest";
import { ProxyService } from "./proxy.service.js";

describe("ProxyService.proxyWS", () => {
  it("ends the proxied sockets with the session that opened them", async () => {
    const session = new Session();
    session.login("proxied", "proxied");
    const context: any = {
      init: async () => context,
      getSession: () => session,
      getCurrentUserId: () => session.userId
    };
    let active = true;
    const core: any = {
      getService: () => ({ getParameters: () => ({}), isActive: async () => active }),
      getContextFromRequest: async () => context
    };
    const service: any = Object.create(ProxyService.prototype);
    service.parameters = { url: "/proxy", backend: "http://backend", requireAuthentication: true };
    let proxied = 0;
    service.rawProxyWS = async () => proxied++;
    const sockets = [new Duplex({ read() {} }), new Duplex({ read() {} })];
    await runWithInstanceStorage({ core } as any, async () => {
      for (const socket of sockets) {
        await service.proxyWS({ url: "/proxy/ws", method: "GET", headers: { upgrade: "websocket" } }, socket);
      }
      assert.strictEqual(proxied, 2);
      await checkLiveSession(context);
      assert.ok(sockets.every(socket => !socket.destroyed));
      active = false;
      await assert.rejects(checkLiveSession(context), WebdaError.SessionEnded);
      assert.ok(sockets.every(socket => socket.destroyed));
      // Once closed, the session is not checked anymore
      await new Promise(resolve => setImmediate(resolve));
      await checkLiveSession(context);
    });
  });
});
