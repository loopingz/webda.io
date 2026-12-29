import { suite, test } from "@webda/test";
import * as assert from "assert";
import WebSocket from "ws";
import { CoreModel, EventRepository, MemoryRepository, registerRepository, useService } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { GraphQLService } from "./graphql.service.js";

/** Open to everybody */
class Page extends CoreModel {
  title: string;
  /** @returns true */
  static canAct(): boolean {
    return true;
  }
}
Page.registerSerializer(true, "GraphQLClosePage");

const SCHEMA: any = { type: "object", properties: { uuid: { type: "string" }, title: { type: "string" } } };
const AGGREGATE = `subscription { Aggregate { Page(uuid: "p1") { title } Pages { results { title } } } }`;

/**
 * @param check - condition to wait for
 * @param message - what it is
 */
async function until(check: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), message);
}

/** A connection of the graphql-transport-ws protocol, that keeps what it receives */
class Connection {
  messages: any[] = [];
  closed = false;

  /** @param socket - the socket */
  constructor(protected socket: WebSocket) {
    socket.on("message", data => this.messages.push(JSON.parse(data.toString())));
    socket.on("close", () => (this.closed = true));
  }

  /**
   * @param port - the port of the server
   * @returns the connection, acknowledged
   */
  static async open(port: number): Promise<Connection> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/graphql`, "graphql-transport-ws");
    const connection = new Connection(socket);
    await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
    connection.send({ type: "connection_init" });
    await until(() => connection.messages.some(m => m.type === "connection_ack"), "not acknowledged");
    return connection;
  }

  /** @param messages - the messages to send, together */
  send(...messages: any[]): void {
    for (const message of messages) this.socket.send(JSON.stringify(message));
  }

  /**
   * @param id - a subscription
   * @returns the values it received
   */
  values(id: string): any[] {
    return this.messages.filter(m => m.type === "next" && m.id === id).map(m => m.payload.data);
  }

  /** Leave without closing the subscriptions */
  close(): void {
    this.socket.close();
  }
}

/** A subscription that is closed listens to nothing */
@suite
class GraphQLSubscriptionCloseTest extends WebdaApplicationTest {
  port: number;
  repository: EventRepository<any>;

  /** @returns the configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        GraphQL: { type: "Webda/GraphQLService", exposeMe: false }
      }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GraphQLService", GraphQLService).addModda("Webda/HttpServer", HttpServer);
    app.getSchemas()["WebdaDemo/Page"] = SCHEMA;
    app.addModel("WebdaDemo/Page", Page, {
      Identifier: "WebdaDemo/Page",
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      PrimaryKey: ["uuid"],
      Events: [],
      Schemas: { Input: SCHEMA },
      Actions: {},
      Import: "",
      Plural: "Pages",
      Reflection: {}
    } as any);
  }

  /** Start the server, with one page */
  async beforeEach(): Promise<void> {
    await super.beforeEach();
    this.repository = new EventRepository(Page, ["uuid"], new MemoryRepository(Page, ["uuid"]) as any);
    registerRepository(Page, this.repository as any);
    await Page.create({ uuid: "p1", title: "one" } as any);
    if (!this.port) {
      (useService("GraphQL" as any) as unknown as GraphQLService).generateSchema();
      const server = useService("HttpServer" as any) as any;
      await server.start("127.0.0.1", 0);
      await until(() => server.server?.listening, "not listening");
      this.port = server.server.address().port;
    }
  }

  /** @returns the number of listeners of the subscriptions */
  listeners(): number {
    return [...(this.repository as any).events.values()].reduce((sum: number, set: Set<any>) => sum + set.size, 0);
  }

  /**
   * Open a subscription, and wait for all its listeners
   * @param connection - the connection
   * @param id - the id of the subscription
   * @param query - the subscription
   */
  async subscribe(connection: Connection, id: string, query = AGGREGATE): Promise<void> {
    const before = this.listeners();
    connection.send({ id, type: "subscribe", payload: { query } });
    // `Page` listens to 4 events, `Pages` to 5
    await until(() => this.listeners() === before + 9, `subscription ${id} is not listening`);
    await until(() => connection.values(id).length > 0, `subscription ${id} has no value`);
  }

  @test
  async aClosedSubscriptionStopsListening() {
    const connection = await Connection.open(this.port);
    for (let i = 0; i < 30; i++) {
      const id = `s${i}`;
      await this.subscribe(connection, id);
      connection.send({ id, type: "complete" });
      // No event is needed: the subscription was waiting for one
      await until(() => this.listeners() === 0, `${this.listeners()} listeners left by ${id}`);
    }
    // The others go on
    await this.subscribe(connection, "a");
    await this.subscribe(connection, "b");
    connection.send({ id: "a", type: "complete" });
    await until(() => this.listeners() === 9, "a is still listening");
    await Page.ref("p1").patch({ title: "two" } as any);
    await until(() => connection.values("b").at(-1).Aggregate.Page?.title === "two", "b received nothing");
    connection.close();
    await until(() => this.listeners() === 0, `${this.listeners()} listeners left by the connection`);
  }

  @test
  async aClientThatLeavesBeforeTheFirstValue() {
    const connection = await Connection.open(this.port);
    for (let i = 0; i < 30; i++) {
      const id = `s${i}`;
      connection.send({ id, type: "subscribe", payload: { query: AGGREGATE } }, { id, type: "complete" });
    }
    // Handled after them
    await this.subscribe(connection, "last");
    await until(() => this.listeners() === 9, `${this.listeners()} listeners`);
    connection.close();
    await until(() => this.listeners() === 0, `${this.listeners()} listeners left by the connection`);

    for (let i = 0; i < 10; i++) {
      const leaving = await Connection.open(this.port);
      leaving.send({ id: "s", type: "subscribe", payload: { query: AGGREGATE } });
      leaving.close();
      await until(() => leaving.closed, "not closed");
    }
    // The server is done with them once it has served another one
    const other = await Connection.open(this.port);
    other.send({ id: "last", type: "subscribe", payload: { query: AGGREGATE } });
    await until(() => other.values("last").length > 0, "no value");
    await until(() => this.listeners() === 9, `${this.listeners()} listeners`);
    other.close();
    await until(() => this.listeners() === 0, `${this.listeners()} listeners left`);
  }

  @test
  async aSourceThatFailsClosesTheOthers() {
    const connection = await Connection.open(this.port);
    await this.subscribe(connection, "failing");
    const { get, getMany } = this.repository as any;
    // The sources read the object together
    (this.repository as any).get = (this.repository as any).getMany = async () => {
      throw new Error("Store unavailable");
    };
    try {
      await this.repository.emit("Updated" as any, { object_id: "p1" } as any);
      await until(() => this.listeners() === 0, `${this.listeners()} listeners left`);
    } finally {
      Object.assign(this.repository, { get, getMany });
    }
    // The server still answers
    const other = await Connection.open(this.port);
    await this.subscribe(other, "after");
    other.close();
    connection.close();
    await until(() => this.listeners() === 0, `${this.listeners()} listeners left`);
  }
}

export { GraphQLSubscriptionCloseTest };
