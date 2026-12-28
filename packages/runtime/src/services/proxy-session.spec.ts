import * as assert from "assert";
import { checkLiveSession, HttpContext, runWithInstanceStorage, Session, WebdaError } from "@webda/core";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { Duplex, Readable } from "node:stream";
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
    });
  });

  /**
   * A proxy service without its application, whose requests come from one session
   * @param backend - address of the backend
   * @returns the service, the context of its requests, and how to end the session
   */
  const proxyTo = (backend: string) => {
    const session = new Session();
    session.login("proxied", "proxied");
    let active = true;
    const metric = { inc() {}, dec() {} };
    const service: any = Object.create(ProxyService.prototype);
    Object.assign(service, {
      parameters: { url: "/proxy", backend, requireAuthentication: true },
      metrics: { http_request_total: metric, http_request_in_flight: metric, http_errors: metric },
      log() {}
    });
    const contextOf = (url: string, headers: any, output?: any): any => {
      const context: any = {
        init: async () => context,
        getSession: () => session,
        getCurrentUserId: () => session.userId,
        getHttpContext: () => http,
        writeHead: (status: number, sent: any) => output.writeHead(status, sent),
        getOutputStream: async () => output
      };
      const http: any = new HttpContext("127.0.0.1", "GET", url, "http", 80, headers);
      http.getRawStream = () => Readable.from([]);
      return context;
    };
    const core: any = {
      getService: () => ({ getParameters: () => ({}), isActive: async () => active }),
      getContextFromRequest: async (req: IncomingMessage) => contextOf(req.url!, { ...req.headers })
    };
    const run = <T>(fn: () => T): T => runWithInstanceStorage({ core } as any, fn);
    return {
      service,
      contextOf,
      run,
      end: () =>
        run(async () => {
          active = false;
          await assert.rejects(checkLiveSession(contextOf("/", {})), WebdaError.SessionEnded);
        })
    };
  };

  /**
   * Start a server on a free local port
   * @param server - the server
   * @returns its port
   */
  const listen = async (server: Server): Promise<number> => {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  };

  it("closes the connection to the backend with the one of the client, and the reverse", async () => {
    const backend = createServer();
    const accepted: Socket[] = [];
    let accept = true;
    backend.on("upgrade", (_req, socket) => {
      accepted.push(socket as Socket);
      socket.on("error", () => {});
      socket.on("end", () => socket.end());
      if (accept) socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    });
    const { service, run, end } = proxyTo(`http://127.0.0.1:${await listen(backend)}`);
    const front = createServer();
    front.on("upgrade", (req, socket, head) => run(() => service.proxyWS(req, socket, head)));
    const port = await listen(front);
    const open = async (answered = true) => {
      const { length } = accepted;
      const client = connect(port, "127.0.0.1");
      client.on("error", () => {});
      client.write("GET /proxy/ws HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
      if (answered) await once(client, "data");
      while (accepted.length === length) await new Promise(resolve => setTimeout(resolve, 5));
      client.resume();
      return { client, backend: accepted[length] };
    };
    const closed = (socket: Socket) => (socket.closed ? undefined : once(socket.resume(), "close"));
    try {
      const left = await open();
      left.client.destroy();
      await closed(left.backend);

      const dropped = await open();
      dropped.backend.destroy();
      await closed(dropped.client);

      const over = await open();
      accept = false;
      // The backend did not answer yet
      const early = await open(false);
      await end();
      await Promise.all([over.client, over.backend, early.client, early.backend].map(closed));

      // Gone before the backend is asked
      const gone = new Duplex({ read() {} });
      gone.destroy();
      const { length } = accepted;
      const context = proxyTo("http://127.0.0.1").contextOf("/", {});
      await service.rawProxyWS(context, `http://127.0.0.1:${(backend.address() as AddressInfo).port}/ws`, gone);
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.strictEqual(accepted.length, length);
    } finally {
      front.close();
      backend.close();
      accepted.forEach(socket => socket.destroy());
    }
  });

  it("reports a backend that does not answer", async () => {
    const closed = createServer();
    const address = `http://127.0.0.1:${await listen(closed)}`;
    await new Promise(resolve => closed.close(resolve));
    const { service, contextOf, run } = proxyTo(address);
    const reported: any[] = [];
    service.log = (level: string, error: any) => level === "ERROR" && reported.push(error.code);
    service.onError = (error: any) => reported.push(error.code);
    const socket = new Duplex({ read() {}, write: (_chunk, _encoding, done) => done() });
    await run(() => service.rawProxyWS(contextOf("/", {}), `${address}/ws`, socket));
    await once(socket, "finish");
    await run(() => service.proxyRoute(contextOf("/proxy/events", {})));
    assert.deepStrictEqual(reported, ["ECONNREFUSED", "ECONNREFUSED"]);
  });

  it("cuts a proxied response with the session of its caller", async () => {
    let answer = true;
    const requests: ServerResponse[] = [];
    const backend = createServer((_req, res) => {
      requests.push(res);
      if (answer) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: 1\n\n");
      }
    });
    const address = `http://127.0.0.1:${await listen(backend)}`;
    for (const started of [true, false]) {
      answer = started;
      requests.length = 0;
      const { service, contextOf, run, end } = proxyTo(address);
      const result: { error?: any } = {};
      let settled: Promise<void>;
      const front = createServer((req, res) => {
        settled = run(() => service.proxyRoute(contextOf(req.url!, {}, res))).catch((error: any) => {
          result.error = error;
          res.destroy();
        });
      });
      const port = await listen(front);
      try {
        const body = fetch(`http://127.0.0.1:${port}/proxy/events`).then(res => res.text());
        body.catch(() => {});
        while (requests.length === 0) await new Promise(resolve => setTimeout(resolve, 5));
        await new Promise(resolve => setTimeout(resolve, 200));
        const left = once(requests[0], "close");
        await end();
        await left;
        await assert.rejects(body);
        await settled!;
        assert.strictEqual(result.error instanceof WebdaError.SessionEnded, !started);
      } finally {
        front.close();
      }
    }
    backend.close();
  });

  it("logs a response that cannot be cut", async () => {
    const backend = createServer((_req, res) => res.writeHead(200).write("data: 1\n\n"));
    const { service, contextOf, run, end } = proxyTo(`http://127.0.0.1:${await listen(backend)}`);
    const logged: any[] = [];
    service.log = (level: string, _message: string, err: any) => level === "ERROR" && logged.push(err.message);
    const context = contextOf("/proxy/events", {});
    context.getOutputStream = async () => {
      throw new Error("session not saved");
    };
    const answered = new Promise<void>(resolve => (service.forwardResponse = async () => resolve()));
    const proxied = run(() => service.proxyRoute(context));
    await answered;
    await end();
    await proxied;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual(logged, ["session not saved"]);
    backend.closeAllConnections();
    backend.close();
  });
});
