import { suite, test } from "@webda/test";
import {
  CoreModel,
  EventRepository,
  HttpContext,
  MemoryRepository,
  MemoryStore,
  RevokedAccess,
  SecureCookie,
  Session,
  Service,
  ServiceParameters,
  WebContext,
  WebdaError,
  callOperation,
  loadModelForAction,
  queryModelWithPermissions,
  registerOperation,
  registerOperationAuthorizer,
  registerRepository,
  registerUserResolver,
  runDryRun,
  runWithContext,
  unregisterOperationAuthorizer,
  useApplication,
  useContext,
  useCore,
  useCoreEvents,
  useInstanceStorage,
  useRepository,
  useService,
  type OperationAuthorizer
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { getQueryLimits, PrependCondition, setQueryLimits } from "@webda/ql";
import * as assert from "assert";
import { vi } from "vitest";
import { Kind } from "graphql";
import { CloseCode, createClient } from "graphql-ws";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { Duplex } from "node:stream";
import { describe, it } from "vitest";
import WebSocket from "ws";
import { RenewingClient } from "../test/renewing-client.js";
import { GraphQLService } from "./graphql.service.js";
import { GraphQLOperationContext } from "./operations.js";
import { DateScalar } from "./types/date.js";
import { GraphQLLong } from "./types/long.js";

/**
 * @param owner - the object owning the relation
 * @param attribute - the attribute of the related model pointing back to the owner
 * @returns what a ModelRelated exposes to GraphQL: the relation condition merged into a query
 */
const relatedOf = (owner: { uuid: string }, attribute: string) => ({
  getQuery: (query: string) => PrependCondition(query, `${attribute} = '${owner.uuid}'`)
});

/**
 * @param context - the caller context
 * @returns true when somebody is logged in
 */
const loggedIn = (context: any): boolean => !!context.getCurrentUserId();

/** Teacher, only visible to logged in users */
class Teacher extends CoreModel {
  name: string;
  static canAct(context: any): boolean {
    return loggedIn(context);
  }
}

/** Classroom: readable by any logged in user, only user "test" can change it */
class Classroom extends CoreModel {
  name: string;
  /** @returns the courses of the classroom (a 1:n relation) */
  get courses() {
    return relatedOf(this, "classroom");
  }
  static canAct(context: any, action: string): boolean {
    return action === "get" ? loggedIn(context) : context.getCurrentUserId() === "test";
  }
}

/** Course: open to everybody */
class Course extends CoreModel {
  name: string;
  value?: number;
  teacher?: string;
  classroom?: string;
  students?: string[];
  /**
   * @param _context - the caller
   * @param action - the action
   * @param object - the object, when there is one
   * @returns true, except to read a course named "secret"
   */
  static canAct(_context?: any, action?: string, object?: any): boolean {
    return !(action === "get" && object?.name === "secret");
  }
}

/** Person: the user model */
class Person extends CoreModel {
  name: string;
  email?: string;
  order?: number;
  /** @readOnly */
  _company?: string;
  laptops?: { uuid: string; name: string }[];
  /** @returns the computers of the person (a 1:n relation) */
  get computers() {
    return relatedOf(this, "owner");
  }
  static canAct(context: any): boolean {
    return loggedIn(context);
  }
}

/** Company: its users are a 1:n relation */
class Company extends CoreModel {
  name: string;
  /** @returns the users of the company (a 1:n relation) */
  get users() {
    return relatedOf(this, "_company");
  }
  static canAct(context: any): boolean {
    return loggedIn(context);
  }
}

/** Computer: child of a person */
class Computer extends CoreModel {
  name: string;
  owner?: string;
  static canAct(context: any): boolean {
    return loggedIn(context);
  }
}

for (const model of [Teacher, Classroom, Course, Person, Company, Computer]) {
  model.registerSerializer(true, `GraphQLSpec${model.name}`);
}

/**
 * This store exists because `Core.getModelStoreCached` falls back to the Registry, whose `Service.authorizeClientEvent`
 * returns false by default: model event subscriptions are refused in default applications (tracked as a follow-up,
 * not fixed here).
 *
 * The store of every model (the Registry: the core gives the events of a model to its fallback store): clients may
 * listen to the events of the models, except "ping" (the default store refuses them all)
 */
class OpenEventsStore extends MemoryStore {
  /**
   * @param event - the event name
   * @returns true when clients may listen to it
   */
  authorizeClientEvent(event: string): boolean {
    return event !== "ping";
  }
}

/**
 * A service sending events to clients
 */
class FakeEventsService extends Service {
  /**
   * @param params - raw parameters
   * @returns parameters
   */
  loadParameters(params: any): ServiceParameters {
    return new ServiceParameters().load(params);
  }

  /** @returns the events clients may listen to */
  getClientEvents(): string[] {
    return ["test", "test2"];
  }

  /**
   * @param event - event name
   * @returns true when authorized
   */
  authorizeClientEvent(event: string): boolean {
    return event === "test";
  }
}

const str = { type: "string" };
const num = { type: "number" };
/** Models of the application and their GraphQL related metadata */
const MODELS: {
  [name: string]: { model: any; properties: any; relations?: any; events?: string[]; plural?: string };
} = {
  Teacher: { model: Teacher, properties: { name: str }, events: ["ping"] },
  Classroom: {
    model: Classroom,
    properties: { name: str },
    relations: { queries: [{ attribute: "courses", model: "WebdaDemo/Course", targetAttribute: "classroom" }] }
  },
  Course: {
    model: Course,
    properties: { name: str, value: num, teacher: str, classroom: str, students: { type: "array", items: str } },
    relations: {
      links: [
        { attribute: "teacher", model: "WebdaDemo/Teacher", type: "LINK" },
        { attribute: "classroom", model: "WebdaDemo/Classroom", type: "LINK" },
        { attribute: "students", model: "WebdaDemo/Person", type: "LINKS_ARRAY" }
      ]
    },
    events: ["test", "test2", "test4"]
  },
  Person: {
    model: Person,
    properties: {
      name: str,
      email: str,
      order: num,
      _company: str,
      laptops: {
        type: "array",
        items: { type: "object", properties: { uuid: str, name: str } }
      }
    },
    relations: {
      queries: [{ attribute: "computers", model: "WebdaDemo/Computer", targetAttribute: "owner" }],
      maps: [
        {
          attribute: "laptops",
          model: "WebdaDemo/Computer",
          targetAttributes: ["name"],
          targetLink: "owner",
          cascadeDelete: false
        }
      ]
    },
    events: ["logout"]
  },
  Company: {
    model: Company,
    properties: { name: str },
    relations: { queries: [{ attribute: "users", model: "WebdaDemo/Person", targetAttribute: "_company" }] },
    plural: "Companies"
  },
  Computer: {
    model: Computer,
    properties: { name: str, owner: str },
    relations: { parent: { attribute: "owner", model: "WebdaDemo/Person" } }
  }
};

/**
 * The GraphQL service on the application models, over HTTP POST and over a real server for the subscriptions
 */
@suite
class GraphQLServiceTest extends WebdaApplicationTest {
  port: number;

  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      services: {
        Fake: { type: "Webda/FakeEventsService" },
        HttpServer: { type: "Webda/HttpServer", port: 0, requestLimit: 100000 },
        GraphQL: { type: "Webda/GraphQLService", userModel: "Person", exposeGraphiQL: false }
      }
    };
  }

  /**
   * Register the models and services of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.getCurrentConfiguration().services.Registry = { type: "Webda/OpenEventsStore" };
    app
      .addModda("Webda/OpenEventsStore", OpenEventsStore)
      .addModda("Webda/FakeEventsService", FakeEventsService)
      .addModda("Webda/GraphQLService", GraphQLService)
      .addModda("Webda/HttpServer", HttpServer);
    for (const [name, definition] of Object.entries(MODELS)) {
      const schema = { type: "object", properties: { uuid: str, ...definition.properties } };
      const id = `WebdaDemo/${name}`;
      app.getSchemas()[id] = <any>schema;
      app.addModel(id, definition.model, {
        Identifier: id,
        Ancestors: [],
        Subclasses: [],
        Relations: definition.relations ?? {},
        PrimaryKey: ["uuid"],
        Events: definition.events ?? [],
        Schemas: { Input: <any>schema, Output: <any>schema },
        Actions: {},
        Import: "",
        Plural: definition.plural ?? `${name}s`,
        Reflection: {}
      });
    }
  }

  /** Resolve the user of a session from the Person model */
  async beforeAll(): Promise<void> {
    await super.beforeAll();
    registerUserResolver({
      resolve: async (id: string) =>
        (await Person.ref(id)
          .get()
          .catch(() => undefined)) as any
    });
  }

  /** Restore the default user resolver */
  async afterAll(): Promise<void> {
    registerUserResolver(undefined);
    await super.afterAll();
  }

  /** Start from empty models */
  async beforeEach(): Promise<void> {
    await super.beforeEach();
    for (const model of [Teacher, Classroom, Course, Person, Company, Computer]) {
      for (const object of (await (model as any).query("LIMIT 1000")).results) {
        await object.delete();
      }
    }
    const parameters = this.service.parameters;
    parameters.maxOperationsPerRequest = 10;
    parameters.exposeGraphiQL = false;
  }

  /** @returns the service under test */
  get service(): GraphQLService {
    return useService("GraphQL" as any) as unknown as GraphQLService;
  }

  /**
   * Send a GraphQL request through the router
   * @param query - GraphQL document
   * @param user - logged user
   * @param variables - variables of the document
   * @param context - context to use, a new one by default
   * @returns the JSON answer
   */
  async gql(query: string, user?: string, variables?: any, context?: WebContext): Promise<any> {
    context ??= await this.newContext();
    const session = new Session();
    if (user) {
      session.login(user, user);
    }
    context.setSession(session);
    return this.http({
      method: "POST",
      url: "/graphql",
      body: JSON.stringify({ query, variables }),
      headers: { "content-type": "application/json; charset=utf-8" },
      context
    });
  }

  /**
   * Create the objects of the query tests
   * @returns the companies, users, courses
   */
  async seed() {
    await Teacher.create({ uuid: "t1", name: "test" } as any);
    await Teacher.create({ uuid: "t2", name: "test2" } as any);
    await Classroom.create({ uuid: "room1", name: "A1" } as any);
    const companies = [
      await Company.create({ uuid: "c1", name: "company 1" } as any),
      await Company.create({ uuid: "c2", name: "company 2" } as any)
    ];
    const users: any[] = [];
    for (const [i, company] of companies.entries()) {
      users.push(await Person.create({ uuid: `u${i + 1}`, name: `User ${i + 1}`, _company: company.uuid } as any));
    }
    await Computer.create({ uuid: "pc1", name: "laptop", owner: "u2" } as any);
    // 8 students: e-mails student1..8@webda.io, order 1..8
    const students: string[] = [];
    for (let i = 1; i <= 8; i++) {
      await Person.create({ uuid: `s${i}`, name: `Student ${i}`, email: `student${i}@webda.io`, order: i } as any);
      students.push(`s${i}`);
    }
    const courses = [] as any[];
    for (let i = 1; i <= 4; i++) {
      courses.push(
        await Course.create({
          uuid: `course${i}`,
          name: `Course ${i}`,
          value: 10 * i,
          teacher: "t1",
          classroom: "room1",
          students: students.slice((i - 1) * 2, (i - 1) * 2 + 2)
        } as any)
      );
    }
    return { companies, users, courses };
  }

  @test
  async query() {
    const { users } = await this.seed();
    const plural = `{ Teachers(query:"") { results { name, uuid } }, Teacher(uuid:"t1") { name } }`;
    // Nobody is logged in: the teachers cannot be read and answer like missing objects
    let result = await this.gql(plural);
    assert.strictEqual(result.data.Teachers.results.length, 0);
    assert.strictEqual(result.errors[0].message, "Object not found");
    result = await this.gql(plural, "test");
    assert.strictEqual(result.errors, undefined);
    assert.deepStrictEqual(result.data.Teachers.results.map(t => t.name).sort(), ["test", "test2"]);
    assert.strictEqual(result.data.Teacher.name, "test");
    // The query argument filters
    result = await this.gql(`{ Teachers(query:"name = 'test2'") { results { uuid } } }`, "test");
    assert.deepStrictEqual(result.data.Teachers.results, [{ uuid: "t2" }]);
    // Relations: a 1:n query of a company
    result = await this.gql(`{ Companies { results { name, users { results { name } } } } }`, "test");
    assert.strictEqual(result.errors, undefined);
    assert.deepStrictEqual(result.data.Companies.results.map(c => [c.name, c.users.results.map(u => u.name)]).sort(), [
      ["company 1", ["User 1"]],
      ["company 2", ["User 2"]]
    ]);
    // Me: the logged user, and its computers
    result = await this.gql(`{ Me { name, computers { results { name } } } }`, users[1].uuid);
    assert.strictEqual(result.errors, undefined);
    assert.deepStrictEqual(result.data.Me, { name: "User 2", computers: { results: [{ name: "laptop" }] } });
    result = await this.gql(`{ Me { name } }`);
    assert.strictEqual(result.data.Me, null);
    // Asked as the operation of the current user on the other transports
    const asked: any[] = [];
    const authorizer: OperationAuthorizer = async (_context, id, _operation, options) => {
      asked.push([id, options]);
      return id !== "Auth.Me";
    };
    registerOperationAuthorizer(authorizer);
    try {
      result = await this.gql(`{ Me { name } }`, users[1].uuid);
      assert.strictEqual(result.errors[0].extensions.code, "PERMISSION_DENIED");
      assert.deepStrictEqual(asked.splice(0), [["Auth.Me", { input: undefined, probe: false }]]);
      result = await this.gql(`{ Me { name } }`);
      assert.strictEqual(result.data.Me, null);
      assert.deepStrictEqual(asked, [], "without user there is nothing to read");
    } finally {
      unregisterOperationAuthorizer(authorizer);
    }
  }

  /**
   * The links of a list are resolved together: one read of the store per target model
   */
  @test
  async linksOfAListAreReadTogether() {
    await this.seed();
    this.service.parameters.maxOperationsPerRequest = 100;
    const reads = { get: [] as string[], getMany: [] as string[][] };
    const repository: any = useRepository(Teacher as any);
    const { get, getMany } = repository;
    repository.get = (key: string) => (reads.get.push(String(key)), get.call(repository, key));
    repository.getMany = (keys: string[]) => (reads.getMany.push(keys.map(String)), getMany.call(repository, keys));
    try {
      const result = await this.gql(`{ Courses { results { uuid, teacher { name, uuid } } } }`, "test");
      assert.strictEqual(result.errors, undefined);
      const courses: any[] = result.data.Courses.results;
      assert.strictEqual(courses.length, 4);
      assert.ok(courses.every(course => course.teacher.uuid));
      assert.deepStrictEqual(reads.get, [], "no teacher should be read alone");
      assert.strictEqual(reads.getMany.length, 1);
      assert.deepStrictEqual(
        [...reads.getMany[0]].sort(),
        courses.map(course => course.teacher.uuid).sort(),
        "each course should ask for its teacher"
      );
    } finally {
      repository.get = get;
      repository.getMany = getMany;
    }
  }

  /**
   * Record the operation events, as an audit does
   * @returns the events seen, and what stops the recording
   */
  operationEvents() {
    const seen = { before: [] as string[], success: [] as string[], failure: [] as string[], callers: [] as any[] };
    const stops = [
      useCoreEvents("Webda.BeforeOperation", ({ operationId }) => void seen.before.push(operationId)),
      useCoreEvents("Webda.OperationSuccess", ({ operationId, context }) => {
        seen.success.push(operationId);
        seen.callers.push([context.getCurrentUserId(), context.getExtension("transport")]);
      }),
      useCoreEvents("Webda.OperationFailure", ({ operationId }) => void seen.failure.push(operationId))
    ];
    return { seen, stop: () => stops.forEach(stop => stop()) };
  }

  /**
   * A read is the operation the other transports call: its events are emitted once per object or list read
   */
  @test
  async readsAreOperations() {
    await this.seed();
    this.service.parameters.maxOperationsPerRequest = 100;
    const { seen, stop } = this.operationEvents();
    try {
      let result = await this.gql(
        `{ Course(uuid: "course1") { name teacher { name } classroom { name courses(query: "value > 10") { results { uuid } } } }
           Courses(query: "value >= 30") { results { uuid } } }`,
        "test"
      );
      assert.strictEqual(result.errors, undefined);
      assert.strictEqual(result.data.Course.teacher.name, "test");
      assert.strictEqual(result.data.Course.classroom.courses.results.length, 3);
      assert.strictEqual(result.data.Courses.results.length, 2);
      const expected = ["Classroom.Get", "Course.Get", "Courses.Query", "Courses.Query", "Teacher.Get"];
      assert.deepStrictEqual([...seen.success].sort(), expected);
      assert.deepStrictEqual([...seen.before].sort(), expected);
      assert.deepStrictEqual(seen.failure, []);
      assert.ok(seen.callers.every(([user, transport]) => user === "test" && transport === "graphql"));

      // The elements of a list of links are read one by one, each as an operation
      seen.success.length = 0;
      result = await this.gql(`{ Course(uuid: "course1") { students { email } } }`, "test");
      assert.strictEqual(result.errors, undefined);
      assert.deepStrictEqual([...seen.success].sort(), ["Course.Get", "Person.Get", "Person.Get"]);

      // A refused read fails as the operation does, once, and answers like a missing object
      seen.success.length = seen.before.length = 0;
      result = await this.gql(`{ Teacher(uuid: "t1") { name } }`);
      assert.deepStrictEqual(
        result.errors.map((error: any) => error.extensions.code),
        ["NOT_FOUND"]
      );
      assert.deepStrictEqual(seen.failure, ["Teacher.Get"]);
      assert.deepStrictEqual(seen.success, []);
      // A list the caller may not read anything of is still a successful query
      seen.failure.length = 0;
      result = await this.gql(`{ Teachers { results { name } } }`);
      assert.deepStrictEqual(result.data.Teachers.results, []);
      assert.deepStrictEqual(seen.success, ["Teachers.Query"]);
      // A key that is not one of the model is a missing object, and a failed read
      seen.success.length = 0;
      result = await this.gql(`{ Teacher { name } }`, "test");
      assert.deepStrictEqual(
        result.errors.map((error: any) => error.extensions.code),
        ["NOT_FOUND"]
      );
      assert.deepStrictEqual(seen.failure, ["Teacher.Get"]);
      // A query that is no filter is refused as the client's fault
      seen.failure.length = 0;
      result = await this.gql(`{ Teachers(query: "DELETE WHERE name = 'x'") { results { name } } }`, "test");
      assert.deepStrictEqual(
        result.errors.map((error: any) => error.extensions.code),
        ["BAD_USER_INPUT"]
      );
      assert.deepStrictEqual(seen.failure, ["Teachers.Query"]);
      // So is one that does not parse, before the operation starts, as over REST
      seen.failure.length = seen.before.length = 0;
      result = await this.gql(`{ Teachers(query: "name = ") { results { name } } }`, "test");
      assert.deepStrictEqual(
        result.errors.map((error: any) => [error.extensions.code, error.message]),
        [["BAD_USER_INPUT", "Query syntax error"]]
      );
      assert.deepStrictEqual([seen.before, seen.failure], [[], ["Teachers.Query"]]);
    } finally {
      stop();
    }
  }

  /**
   * The total of a list is counted by the query operation, as its `count` input, when the selection names it
   */
  @test
  async theTotalIsCountedByTheQueryOperation() {
    await this.seed();
    const asked: any[] = [];
    const authorizer: OperationAuthorizer = async (_context, id, _operation, options) => {
      if (id === "Courses.Query" && !options.probe) asked.push(options.input);
      return true;
    };
    registerOperationAuthorizer(authorizer);
    // A total is only given when the permission query of the model decides alone what its callers read
    (Course as any).getPermissionQuery = () => ({ query: "", partial: false });
    const { seen, stop } = this.operationEvents();
    try {
      let result = await this.gql(`{ Courses(query: "value >= 30") { results { uuid } total { value } } }`, "test");
      assert.strictEqual(result.errors, undefined);
      assert.deepStrictEqual(result.data.Courses.total, { value: 2 });
      // One call counts and reads
      assert.deepStrictEqual(seen.success, ["Courses.Query"]);
      assert.deepStrictEqual(asked.splice(0), [{ query: "value >= 30", count: true }]);
      // Through fragments too
      result = await this.gql(
        `query { Courses { ...Page } }
         fragment Page on CourseQueryResult { ... on CourseQueryResult { total { value } } }`,
        "test"
      );
      assert.deepStrictEqual(result.data.Courses.total, { value: 4 });
      assert.deepStrictEqual(asked.splice(0), [{ query: "", count: true }]);
      // Not selected: not counted
      result = await this.gql(`{ Courses { results { uuid } } }`, "test");
      assert.strictEqual(result.errors, undefined);
      assert.deepStrictEqual(asked.splice(0), [{ query: "" }]);
      // The list of a relation counts with its condition
      seen.success.length = 0;
      await Course.create({ uuid: "elsewhere", name: "Elsewhere", value: 50, classroom: "room2" } as any);
      result = await this.gql(
        `{ Classroom(uuid: "room1") { courses(query: "value > 10") { total { value } } } }`,
        "test"
      );
      assert.strictEqual(result.errors, undefined);
      assert.deepStrictEqual(result.data.Classroom.courses.total, { value: 3 });
      assert.deepStrictEqual(seen.success.sort(), ["Classroom.Get", "Courses.Query"]);
      assert.strictEqual(asked.splice(0)[0].count, true);
    } finally {
      delete (Course as any).getPermissionQuery;
      stop();
      unregisterOperationAuthorizer(authorizer);
    }
  }

  /**
   * Subscribing is one call of the operation that reads what is subscribed to; what is delivered later is not a call
   */
  @test
  async subscribingIsOneOperation() {
    // Its own repository: a subscription left by another test still listens to the previous one
    const previous = useRepository(Course as any);
    registerRepository(Course, new EventRepository(Course, ["uuid"], new MemoryRepository(Course, ["uuid"])) as any);
    await Course.ref("c1").create({ name: "one", value: 10 } as any);
    const client = await this.client("test");
    const { seen, stop } = this.operationEvents();
    try {
      await this.subscribe(client, `subscription { Course(uuid: "c1") { name } }`, async (data, i) => {
        if (i === 1) {
          assert.deepStrictEqual([seen.before, seen.success], [["Course.Get"], ["Course.Get"]]);
          await Course.ref("c1").patch({ name: "two" } as any);
          return false;
        }
        assert.strictEqual(data.Course.name, "two");
        return true;
      });
      assert.deepStrictEqual([seen.before, seen.success, seen.failure], [["Course.Get"], ["Course.Get"], []]);
      assert.deepStrictEqual(seen.callers, [["test", "graphql"]]);

      seen.before.length = seen.success.length = 0;
      await this.subscribe(
        client,
        `subscription { Courses(query: "value = 10") { results { name } } }`,
        async (data, i) => {
          if (i === 1) {
            assert.deepStrictEqual(seen.success, ["Courses.Query"]);
            await Course.ref("c2").create({ name: "three", value: 10 } as any);
            return false;
          }
          assert.strictEqual(data.Courses.results.length, 2);
          return true;
        }
      );
      assert.deepStrictEqual([seen.before, seen.success, seen.failure], [["Courses.Query"], ["Courses.Query"], []]);

      // The events of an object: listening requires reading it, once
      seen.before.length = seen.success.length = 0;
      await this.subscribe(client, `subscription { CourseEvents(uuid: "c1") { test } }`, () => true);
      assert.deepStrictEqual([seen.before, seen.success], [["Course.Get"], ["Course.Get"]]);

      // Refused as the operation is: before it starts for a query that does not parse, as a failed read for a missing
      // object
      seen.before.length = seen.success.length = 0;
      const syntax = await this.subscribe(
        client,
        `subscription { Courses(query: "value = ") { results { name } } }`,
        () => true
      ).catch(err => err);
      assert.deepStrictEqual([syntax.extensions.code, syntax.message], ["BAD_USER_INPUT", "Query syntax error"]);
      assert.deepStrictEqual([seen.before, seen.failure.splice(0)], [[], ["Courses.Query"]]);
      const missing = await this.subscribe(client, `subscription { Course(uuid: "gone") { name } }`, () => true).catch(
        err => err
      );
      assert.strictEqual(missing.extensions.code, "NOT_FOUND");
      assert.deepStrictEqual([seen.before, seen.failure, seen.success], [["Course.Get"], ["Course.Get"], []]);
    } finally {
      stop();
      await client.dispose();
      registerRepository(Course, previous as any);
    }
  }

  /**
   * A read whose operation is skipped by a dry run returns no object: its report is not one
   */
  @test
  async aReadSkippedByADryRunIsNotAnObject() {
    const fake: any = useService("Fake" as any);
    let called = 0;
    fake.read = async () => {
      called++;
      return { name: "read" };
    };
    registerOperation("Dry.Read", {
      service: "Fake",
      method: "read",
      input: "void",
      output: "void",
      dryRun: "skip"
    } as any);
    const service: any = useService("GraphQL" as any);
    try {
      assert.deepStrictEqual(await service.callReadOperation("Dry.Read", await this.newContext(), async () => {}), {
        name: "read"
      });
      const context = await this.newContext();
      await assert.rejects(
        () => runDryRun(() => service.callReadOperation("Dry.Read", context, async () => {})),
        (err: any) => {
          assert.strictEqual(err.message, "Dry.Read is skipped by the dry run: nothing was read");
          assert.deepStrictEqual(err.extensions, { code: "DRY_RUN", operationId: "Dry.Read" });
          return true;
        }
      );
      assert.strictEqual(called, 1);
    } finally {
      delete useInstanceStorage().operations["Dry.Read"];
      delete fake.read;
    }
  }

  /**
   * `Me` is the `Auth.Me` operation when a service registered it: its checks, its events, its method
   */
  @test
  async meIsTheOperationOfTheCurrentUser() {
    await this.seed();
    const fake: any = useService("Fake" as any);
    let called = 0;
    fake.me = async () => {
      called++;
      return { entry: "public" };
    };
    registerOperation("Auth.Me", { service: "Fake", method: "me", input: "void", output: "void" } as any);
    const { seen, stop } = this.operationEvents();
    try {
      let result = await this.gql(`{ Me { name } }`, "u2");
      assert.strictEqual(result.errors, undefined);
      // The fields are resolved on the user, not on what the operation answers
      assert.deepStrictEqual(result.data.Me, { name: "User 2" });
      assert.deepStrictEqual([seen.before, seen.success, called], [["Auth.Me"], ["Auth.Me"], 1]);
      assert.deepStrictEqual(seen.callers, [["u2", "graphql"]]);
      // Without user there is nothing to read
      result = await this.gql(`{ Me { name } }`);
      assert.deepStrictEqual([result.data.Me, called, seen.failure], [null, 1, []]);
      // What the operation refuses is refused
      fake.me = async () => {
        throw new WebdaError.Forbidden("Not you");
      };
      result = await this.gql(`{ Me { name } }`, "u2");
      assert.strictEqual(result.errors[0].extensions.code, "PERMISSION_DENIED");
      assert.deepStrictEqual(seen.failure, ["Auth.Me"]);
    } finally {
      stop();
      delete useInstanceStorage().operations["Auth.Me"];
      delete fake.me;
    }
  }

  /**
   * A model no DomainService registered operations for is read by GraphQL itself: the same checks, under an id made
   * of the name of its class (`Teacher.Query`, where the DomainService registers `Teachers.Query`), the same answers,
   * and no operation event but the refusal
   */
  @test
  async aModelWithoutOperationsIsCheckedTheSame() {
    await this.seed();
    const operations = useInstanceStorage().operations;
    const registered = { "Teacher.Get": operations["Teacher.Get"], "Teachers.Query": operations["Teachers.Query"] };
    assert.ok(registered["Teacher.Get"] && registered["Teachers.Query"]);
    const refused = new Set<string>();
    const asked: any[] = [];
    const authorizer: OperationAuthorizer = async (_context, id, _operation, options) => {
      asked.push([id, options.probe, options.input]);
      return !refused.has(id);
    };
    // The id of the list, without a registered operation
    const named = (id: string) => id.replace("Teacher.Query", "Teachers.Query");
    const events: string[] = [];
    const stops = (["BeforeOperation", "OperationSuccess", "OperationFailure", "OperationRefused"] as const).map(name =>
      useCoreEvents(`Webda.${name}`, ({ operationId }: any) => void events.push(`${name} ${named(operationId)}`))
    );
    registerOperationAuthorizer(authorizer);
    const scenario = async () => {
      const answers: any[] = [];
      const run = async (query: string, user?: string) => {
        const { data, errors } = await this.gql(query, user);
        answers.push([query, user, data, errors?.map((error: any) => [error.extensions.code, error.message])]);
      };
      await run(`{ Teacher(uuid: "t1") { name } }`);
      await run(`{ Teacher(uuid: "t1") { name } }`, "test");
      await run(`{ Teacher(uuid: "gone") { name } }`, "test");
      await run(`{ Teachers(query: "name = 'test2'") { results { uuid } total { value } } }`, "test");
      await run(`{ Teachers { results { uuid } } }`);
      await run(`{ Teachers(query: "name = ") { results { uuid } } }`, "test");
      await run(`{ Teachers(query: "DELETE WHERE name = 'test'") { results { uuid } } }`, "test");
      for (const ids of [["Teacher.Get"], ["Teachers.Query", "Teacher.Query"]]) {
        ids.forEach(id => refused.add(id));
        await run(`{ Teacher(uuid: "t1") { name } }`, "test");
        await run(`{ Teachers { results { uuid } } }`, "test");
        refused.clear();
      }
      return { answers, asked: asked.splice(0), events: events.splice(0) };
    };
    try {
      const served = await scenario();
      Object.keys(registered).forEach(id => delete operations[id]);
      const direct = await scenario();
      assert.deepStrictEqual(direct.answers, served.answers);
      // The authorizers are asked the same questions: a list that counts is the only difference, the operation takes
      // the count as an input
      const question = ([id, probe, input]: any[]) => [named(id), probe, input && { ...input, count: undefined }];
      assert.deepStrictEqual(direct.asked.map(question), served.asked.map(question));
      // Only the refusals are events without an operation
      assert.ok(served.events.includes("BeforeOperation Teacher.Get"));
      assert.deepStrictEqual(
        direct.events,
        served.events.filter(event => event.startsWith("OperationRefused"))
      );
      assert.deepStrictEqual(direct.events, ["OperationRefused Teacher.Get", "OperationRefused Teachers.Query"]);
    } finally {
      Object.assign(operations, registered);
      unregisterOperationAuthorizer(authorizer);
      stops.forEach(stop => stop());
    }
  }

  /**
   * A relation that is not set has no target: null, not an error
   */
  @test
  async unsetRelationsAreNull() {
    await Teacher.create({ uuid: "t1", name: "test" } as any);
    await Course.create({ uuid: "free", name: "No teacher" } as any);
    await Course.create({ uuid: "taught", name: "Teacher", teacher: "t1" } as any);
    await Course.create({ uuid: "dangling", name: "Gone teacher", teacher: "gone" } as any);
    await Computer.create({ uuid: "orphan", name: "No owner" } as any);
    const { seen, stop } = this.operationEvents();
    try {
      let result = await this.gql(
        `{ Courses(query: "uuid != 'dangling'") { results { uuid teacher { name } } } }`,
        "test"
      );
      assert.strictEqual(result.errors, undefined);
      assert.deepStrictEqual(
        result.data.Courses.results.sort((a: any, b: any) => a.uuid.localeCompare(b.uuid)),
        [
          { uuid: "free", teacher: null },
          { uuid: "taught", teacher: { name: "test" } }
        ]
      );
      // Nothing is read for a relation without target
      assert.deepStrictEqual(seen.success.sort(), ["Courses.Query", "Teacher.Get"]);
      // A parent too
      result = await this.gql(`{ Computer(uuid: "orphan") { name owner { name } } }`, "test");
      assert.strictEqual(result.errors, undefined);
      assert.deepStrictEqual(result.data.Computer, { name: "No owner", owner: null });
      // A target that no longer exists is still reported
      result = await this.gql(`{ Course(uuid: "dangling") { uuid teacher { name } } }`, "test");
      assert.deepStrictEqual(result.data.Course, { uuid: "dangling", teacher: null });
      assert.deepStrictEqual(
        result.errors.map((error: any) => [error.extensions.code, error.path.join(".")]),
        [["NOT_FOUND", "Course.teacher"]]
      );
    } finally {
      stop();
    }
  }

  @test
  async relations() {
    await this.seed();
    const query = `{ Courses { results { uuid, name, teacher { name, uuid }, classroom { name, uuid }, students { email } } } }`;
    // Every link costs one operation: the default limit is reached
    let context = await this.newContext();
    let result = await this.gql(query, "test", undefined, context);
    assert.ok(result.errors.length > 0);
    assert.ok(result.errors.every(err => err.message === "Too many operations"));
    assert.ok(result.errors.every(err => err.extensions.code === "TOO_MANY_OPERATIONS"));
    this.service.parameters.maxOperationsPerRequest = 100;
    context = await this.newContext();
    result = await this.gql(query, "test", undefined, context);
    assert.strictEqual(result.errors, undefined);
    assert.strictEqual(result.data.Courses.results.length, 4);
    const course = result.data.Courses.results.find(c => c.uuid === "course1");
    assert.deepStrictEqual(course.teacher, { name: "test", uuid: "t1" });
    assert.deepStrictEqual(course.classroom, { name: "A1", uuid: "room1" });
    assert.deepStrictEqual(course.students.map(s => s.email).sort(), ["student1@webda.io", "student2@webda.io"]);
    assert.ok(context.getExtension<any>("graphql").count >= 12);
    // Filter of a links field
    result = await this.gql(`{ Courses { results { uuid, students(filter:"email LIKE '%4%'") { email } } } }`, "test");
    assert.strictEqual(result.errors, undefined);
    assert.strictEqual(result.data.Courses.results.map(c => c.students).filter(i => i.length > 0).length, 1);
    result = await this.gql(
      `{ Courses { results { uuid, students(filter:"order > 5 AND email LIKE '%webda.io'") { email } } } }`,
      "test"
    );
    assert.deepStrictEqual(
      result.data.Courses.results
        .flatMap(c => c.students)
        .map(s => s.email)
        .sort(),
      ["student6@webda.io", "student7@webda.io", "student8@webda.io"]
    );
    // A filter that is not valid is the client fault
    result = await this.gql(`{ Courses { results { students(filter:"order >") { email } } } }`, "test");
    assert.strictEqual(result.errors[0].extensions.code, "BAD_USER_INPUT");
    // Single object, then the 1:n query of its classroom and the parent of a child
    result = await this.gql(
      `{ Course(uuid: "course1") { classroom { uuid, name, courses(query:"value > 10") { results { uuid } } } } }`,
      "test"
    );
    assert.strictEqual(result.errors, undefined);
    assert.deepStrictEqual(result.data.Course.classroom.courses.results.map(c => c.uuid).sort(), [
      "course2",
      "course3",
      "course4"
    ]);
    result = await this.gql(`{ Computer(uuid: "pc1") { name, owner { name } } }`, "test");
    assert.strictEqual(result.errors, undefined);
    assert.deepStrictEqual(result.data.Computer, { name: "laptop", owner: { name: "User 2" } });
    // A map: the duplicated data of the linked objects only gives their key, an object that is gone is dropped
    await Person.ref("u2").patch({
      laptops: [
        { uuid: "pc1", name: "laptop" },
        { uuid: "gone", name: "x" }
      ]
    } as any);
    result = await this.gql(`{ Person(uuid: "u2") { laptops { name owner { name } } } }`, "test");
    assert.strictEqual(result.errors, undefined);
    assert.deepStrictEqual(result.data.Person.laptops, [{ name: "laptop", owner: { name: "User 2" } }]);
    result = await this.gql(`{ Person(uuid: "u2") { laptops(filter:"name = 'x'") { name } } }`, "test");
    assert.deepStrictEqual(result.data.Person.laptops, []);
  }

  @test
  async graphiql() {
    this.service.parameters.exposeGraphiQL = true;
    let body = await this.http({
      url: "/graphql",
      headers: { "content-type": "application/json; charset=utf-8" },
      context: await this.newContext()
    });
    assert.ok(body.includes("graphiql.min.js"), "Should contain graphiql");
    // Ensure {{URL}} and {{WSURL}} are replaced
    assert.ok(body.includes("http://test.webda.io/graphql"), "Should contain the url");
    assert.ok(body.includes("ws://test.webda.io/graphql"), "Should contain the websocket url");
    assert.ok(!body.includes("{{"), "Should not contain placeholders");

    body = await this.http({
      url: "/graphql",
      headers: { "content-type": "application/json; charset=utf-8", "X-GraphiQL-Schema": "true" },
      context: await this.newContext()
    });
    assert.ok(body.includes("type Query"), "Should contain schema");
    assert.ok(
      body.match(/type Query {[\w\W]*Teacher\(uuid: String\): Teacher[\w\W]*Me: Person[\w\W]*}/gm),
      "Should contain the models and Me"
    );
    assert.ok(body.includes("type Subscription"), "Should contain the subscriptions");
    assert.ok(body.includes("Aggregate"), "Should contain the aggregate subscription");

    this.service.parameters.exposeGraphiQL = false;
    await assert.rejects(
      async () =>
        this.http({
          url: "/graphql",
          headers: { "content-type": "application/json; charset=utf-8" },
          context: await this.newContext()
        }),
      WebdaError.NotFound
    );
  }

  @test
  async mutations() {
    const context = await this.newContext();
    const create = `mutation createClassroom($classroom:ClassroomInput) { createClassroom(Classroom:$classroom) { name uuid } }`;
    const update = `mutation updateClassroom($classroom:ClassroomInput, $uuid:String) { updateClassroom(Classroom:$classroom, uuid:$uuid) { name } }`;
    const remove = `mutation deleteClassroom($uuid:String) { deleteClassroom(uuid:$uuid) { success } }`;

    // Successful creation, update and deletion by the user allowed to
    // (the key is generated by the server: a uuid sent by the client is ignored)
    let result = await this.gql(create, "test", { classroom: { name: "test", uuid: "room" } }, context);
    assert.strictEqual(result.errors, undefined);
    const uuid = result.data.createClassroom.uuid;
    assert.notStrictEqual(uuid, "room");
    assert.ok(await Classroom.ref(uuid).exists());
    assert.ok(!(await Classroom.ref("room").exists()));
    result = await this.gql(update, "test", { classroom: { name: "test2" }, uuid }, context);
    assert.strictEqual(result.errors, undefined);
    assert.strictEqual(((await Classroom.ref(uuid).get()) as any).name, "test2");

    // test2 can read the classroom but not change it: refused with PERMISSION_DENIED
    result = await this.gql(create, "test2", { classroom: { name: "test2" } }, context);
    assert.strictEqual(result.errors[0].extensions.code, "PERMISSION_DENIED");
    assert.strictEqual((await Classroom.query("")).results.length, 1);
    result = await this.gql(update, "test2", { classroom: { name: "test3" }, uuid }, context);
    assert.strictEqual(result.errors[0].extensions.code, "PERMISSION_DENIED");
    assert.strictEqual(((await Classroom.ref(uuid).get()) as any).name, "test2");
    result = await this.gql(remove, "test2", { uuid }, context);
    assert.strictEqual(result.errors[0].extensions.code, "PERMISSION_DENIED");
    assert.ok(await Classroom.ref(uuid).exists());

    // Nobody logged in: the classroom cannot even be read
    result = await this.gql(remove, undefined, { uuid });
    assert.strictEqual(result.errors[0].extensions.code, "NOT_FOUND");
    assert.ok(await Classroom.ref(uuid).exists());

    result = await this.gql(remove, "test", { uuid }, context);
    assert.strictEqual(result.errors, undefined);
    assert.deepStrictEqual(result.data.deleteClassroom, { success: true });
    assert.ok(!(await Classroom.ref(uuid).exists()));
  }

  /**
   * Start the HTTP server of the application once
   * @returns the base url of the websocket endpoint
   */
  async wsUrl(): Promise<string> {
    if (!this.port) {
      const http = useService("HttpServer" as any) as any;
      await http.start("127.0.0.1", 0);
      for (let i = 0; i < 100 && !http.server?.listening; i++) {
        await new Promise(r => setTimeout(r, 20));
      }
      // A service that could not be created is undefined, and may come before the HttpServer
      const services = useCore().getServices() as any;
      const { HttpServer } = services;
      delete services.HttpServer;
      services.Broken = undefined;
      services.HttpServer = HttpServer;
      this.port = http.server.address().port;
    }
    return `ws://127.0.0.1:${this.port}/graphql`;
  }

  /**
   * A graphql-ws client
   * @param user - the user the connection is authenticated as, through a session cookie
   * @param headers - headers of the upgrade request
   * @returns the client
   */
  async client(user?: string, headers: Record<string, string> = {}) {
    if (user) {
      const ctx = await this.newWebContext(new HttpContext("test.webda.io", "GET", "/graphql"));
      await SecureCookie.save("webda", ctx, { userId: user } as any);
      headers.Cookie = `webda=${(<any>ctx)._cookie["webda"].value}`;
    }
    const http = useService("HttpServer" as any) as any;
    const url = await this.wsUrl();
    const createConnection = () => {
      const clientSock: any = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          cb();
          setImmediate(() => {
            if (!serverSock.destroyed) {
              if (serverSock.isPaused()) serverSock.resume();
              serverSock.push(chunk);
            }
          });
        },
        final(cb) {
          cb();
          setImmediate(() => {
            if (!serverSock.destroyed) serverSock.push(null);
          });
        }
      });
      const serverSock: any = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          cb();
          setImmediate(() => {
            if (!clientSock.destroyed) {
              if (clientSock.isPaused()) clientSock.resume();
              clientSock.push(chunk);
            }
          });
        },
        final(cb) {
          cb();
          setImmediate(() => {
            if (!clientSock.destroyed) clientSock.push(null);
          });
        }
      });
      for (const s of [clientSock, serverSock]) {
        s.setTimeout = () => s;
        s.setNoDelay = () => s;
        s.setKeepAlive = () => s;
        s.address = () => ({ port: this.port });
        s.remoteAddress = "127.0.0.1";
        s.on("newListener", (ev: string) => {
          if (ev === "data") queueMicrotask(() => s.resume());
        });
      }
      clientSock.on("close", () => serverSock.destroy());
      serverSock.on("close", () => clientSock.destroy());
      http.server.emit("connection", serverSock);
      queueMicrotask(() => clientSock.emit("connect"));
      return clientSock;
    };
    return createClient({
      url,
      webSocketImpl: class extends WebSocket {
        /**
         * @param address - server url
         * @param protocols - subprotocols
         */
        constructor(address, protocols) {
          super(address, protocols, { headers, createConnection: createConnection as any });
        }
      }
    });
  }

  /**
   * Run a subscription: the handler sees each event and stops the subscription by returning true
   * @param client - the graphql-ws client
   * @param query - the subscription
   * @param handler - called with each event and its position
   */
  async subscribe(client: ReturnType<typeof createClient>, query: string, handler: (event: any, i: number) => any) {
    let timer: NodeJS.Timeout;
    const iterator = client.iterate({ query });
    try {
      await Promise.race([
        (async () => {
          let i = 0;
          for await (const event of iterator) {
            if (event.errors) {
              throw event.errors[0];
            }
            if ((await handler(event.data, ++i)) === true) {
              return;
            }
          }
        })(),
        new Promise<void>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Subscription timed out: ${query}`)), 5000);
        })
      ]);
    } finally {
      clearTimeout(timer);
      await iterator.return?.();
    }
  }

  /**
   * @param fn - a subscription expected to fail
   * @returns the message of the first error the subscription fails with
   */
  async refusal(fn: () => Promise<void>): Promise<string> {
    try {
      await fn();
    } catch (err) {
      return Array.isArray(err) ? err[0].message : err.message;
    }
    return "no error";
  }

  @test
  async objectSubscription() {
    const client = await this.client();
    try {
      await Course.ref("test").create({ name: "test" } as any);
      // Subscription on an object: update then deletion
      await this.subscribe(client, `subscription { Course(uuid:"test") { name uuid } }`, async (data, i) => {
        if (i === 1) {
          assert.strictEqual(data.Course.name, "test");
          await Course.ref("test").patch({ name: "test2" } as any);
        } else if (i === 2) {
          assert.strictEqual(data.Course.name, "test2");
          await Course.ref("test").delete();
        } else {
          assert.strictEqual(data.Course, null);
          return true;
        }
      });
      // An object that does not exist cannot be listened to
      assert.strictEqual(
        await this.refusal(() => this.subscribe(client, `subscription { Course(uuid:"nope") { name } }`, () => true)),
        "Object not found"
      );
    } finally {
      await client.dispose();
    }
  }

  @test({ timeout: 90000 })
  async anOpenSocketEndsWithItsSession() {
    const parameters: any = useService("SessionManager").getParameters();
    const tokens = useService("TokenService").getParameters();
    const { connectionCheckInterval } = parameters;
    const { revocationCacheTtl } = tokens;
    tokens.revocationCacheTtl = 1;
    await Course.ref("live").create({ name: "live" } as any);
    try {
      for (const credential of ["cookie", "bearer"]) {
        for (const trigger of ["nothing", "event", "operation"]) {
          const idle = trigger === "nothing";
          const user = `gql-${credential}-${trigger}-${Date.now()}`;
          const headers: Record<string, string> = {};
          if (credential === "bearer") {
            const session = new Session();
            session.login(user, `${user}:email`);
            headers.Authorization = `Bearer ${(await useService("TokenService").issue(session)).accessToken}`;
          }
          // Only the operations check when the periodic check is far away
          parameters.connectionCheckInterval = idle ? 1 : 3600;
          const client = await this.client(credential === "cookie" ? user : undefined, headers);
          let connections = 0;
          client.on("connecting", () => connections++);
          const closed = new Promise<any>(resolve => client.on("closed", resolve));
          let timer: NodeJS.Timeout;
          try {
            const iterator = client.iterate<any>({ query: `subscription { Course(uuid:"live") { name } }` });
            assert.strictEqual((await iterator.next()).value.data.Course.name, "live");
            const next = iterator.next().then(
              result => ({ received: result.value }),
              error => ({ error })
            );
            await RevokedAccess.create({
              key: `user:${user}`,
              notBefore: Date.now() + 1,
              expiresAt: Date.now() + 3600000
            } as any);
            if (!idle) {
              // Past the time another instance's revocation can be missed
              await new Promise(resolve => setTimeout(resolve, 1100));
              if (trigger === "event") {
                await Course.ref("live").patch({ name: "live" } as any);
              } else {
                const query = client.iterate({ query: `{ Course(uuid:"live") { name } }` });
                await assert.rejects(query.next(), (error: any) => error.code === 4401);
              }
            }
            const late = new Promise<any>(resolve => (timer = setTimeout(() => resolve("still open"), 12000)));
            const event = await Promise.race([closed, late]);
            assert.strictEqual(event.code, 4401, `${credential} ${trigger} ${event}`);
            assert.strictEqual(event.reason, "Session ended");
            assert.strictEqual(((await next) as any).error?.code, 4401, "nothing is delivered after the revocation");
            await new Promise(resolve => setTimeout(resolve, 1500));
            assert.strictEqual(connections, 1, "the client does not try again by itself");
          } finally {
            clearTimeout(timer!);
            await client.dispose();
          }
        }
      }
    } finally {
      parameters.connectionCheckInterval = connectionCheckInterval;
      tokens.revocationCacheTtl = revocationCacheTtl;
    }
  }

  @test({ timeout: 90000 })
  async whatStillRunsIsRefusedOnceTheSessionIsOver() {
    const parameters: any = useService("SessionManager").getParameters();
    const tokens = useService("TokenService").getParameters();
    const { connectionCheckInterval } = parameters;
    const { revocationCacheTtl } = tokens;
    parameters.connectionCheckInterval = 1;
    tokens.revocationCacheTtl = 1;
    const operations: any = useInstanceStorage().operations;
    operations["Test.Nested"] = {
      id: "Test.Nested",
      service: "SessionManager",
      method: "getSessionTtl",
      input: "void",
      output: "void"
    };
    await Course.ref("work").create({ name: "work" } as any);
    const { canAct } = Course;
    let caller: any;
    Course.canAct = (context, action, object) => {
      caller = context;
      return canAct(context, action, object);
    };
    const attempt = async () => {
      const refusals: string[] = [];
      for (const context of [caller, new GraphQLOperationContext(caller, undefined)]) {
        for (const run of [
          () => callOperation(context, "Test.Nested"),
          () => loadModelForAction(Course, "work", context, "get"),
          () => queryModelWithPermissions(Course, "", context)
        ]) {
          await run().catch(error => refusals.push(error.message));
        }
      }
      return refusals;
    };
    try {
      for (const first of ["session", "client"]) {
        const user = `gql-work-${first}-${Date.now()}`;
        const client = await this.client(user);
        const closed = new Promise<any>(resolve => client.on("closed", resolve));
        try {
          const iterator = client.iterate<any>({ query: `subscription { Course(uuid:"work") { name } }` });
          assert.strictEqual((await iterator.next()).value.data.Course.name, "work");
          iterator.next().catch(() => undefined);
          assert.deepStrictEqual(await attempt(), []);
          if (first === "client") {
            await client.dispose();
            await closed;
          }
          await RevokedAccess.create({
            key: `user:${user}`,
            notBefore: Date.now() + 1,
            expiresAt: Date.now() + 3600000
          } as any);
          if (first === "session") {
            assert.strictEqual((await closed).code, 4401);
          } else {
            await new Promise(resolve => setTimeout(resolve, 1100));
          }
          assert.deepStrictEqual(await attempt(), Array(6).fill("Session ended"), `${first} first`);
        } finally {
          await client.dispose();
        }
      }
    } finally {
      Course.canAct = canAct;
      delete operations["Test.Nested"];
      parameters.connectionCheckInterval = connectionCheckInterval;
      tokens.revocationCacheTtl = revocationCacheTtl;
    }
  }

  @test
  theGuideShowsTheTestedClient() {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
    const guide = read("../../../docs/pages/Modules/graphql/Subscriptions.md");
    assert.ok(guide.includes("```typescript\n" + read("../test/renewing-client.ts") + "```"));
  }

  @test({ timeout: 90000 })
  async aClientThatRenewsItsTokenFollowsTheEvents() {
    const tokens = useService("TokenService");
    const parameters = tokens.getParameters();
    const { accessTtl } = parameters;
    parameters.accessTtl = 2;
    const user = `gql-renewing-${Date.now()}`;
    const issue = async () => {
      const session = new Session();
      session.login(user, `${user}:email`);
      return (await tokens.issue(session)).accessToken;
    };
    await Course.ref("renewing").create({ name: "renewing" } as any);
    const emit = (type: string) => (useRepository(Course as any) as any).emit("test", { object_id: "renewing", type });
    const asked: boolean[] = [];
    let loggedOut = false;
    const client = new RenewingClient({
      url: await this.wsUrl(),
      maxDelay: 100,
      getToken: async renew => {
        asked.push(renew);
        if (loggedOut) throw new Error("log in again");
        // Nobody listens between the two connections
        if (renew) await emit("missed");
        return issue();
      }
    });
    const received: string[] = [];
    let opened = 0;
    let failure: any;
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 2000 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(check());
    };
    const stop = client.subscribe<any>(
      { query: "subscription { CoursesEvents { test } }" },
      {
        next: ({ data }) => {
          if (data?.CoursesEvents?.test) received.push(data.CoursesEvents.test.type);
        },
        // Sent as soon as the subscription is open
        subscribed: () => void emit(opened++ ? "after" : "before"),
        error: error => (failure = error)
      }
    );
    try {
      await until(() => received.includes("before"));
      await until(() => received.includes("after"));
      assert.ok(opened >= 2);
      assert.deepStrictEqual(asked.slice(0, 2), [false, true]);
      assert.ok(!received.includes("missed"), "not sent again");
      // A connection that is cut is opened again too
      const { length } = asked;
      for (const socket of (this.service as any).wss.clients) socket.terminate();
      await until(() => asked.length > length);
      loggedOut = true;
      await until(() => failure !== undefined);
      assert.strictEqual(failure.message, "log in again");
      stop();
    } finally {
      parameters.accessTtl = accessTtl;
      await client.dispose();
    }
  }

  @test
  async querySubscription() {
    const client = await this.client();
    try {
      await Course.ref("test").create({ name: "test", value: 10 } as any);
      await Course.ref("test2").create({ name: "test2", value: 10 } as any);
      await this.subscribe(
        client,
        `subscription { Courses(query:"value=10 ORDER BY uuid ASC") { results { name uuid } continuationToken } }`,
        async (data, i) => {
          const names = data.Courses.results.map(c => c.name);
          if (i === 1) {
            assert.deepStrictEqual(names, ["test", "test2"]);
            await Course.ref("test2").patch({ name: "test2b" } as any);
          } else if (i === 2) {
            assert.deepStrictEqual(names, ["test", "test2b"]);
            // test3 matches the query so the results are computed again; test4 does not match: no event, and the
            // next results (after the deletion below) do not hold it
            await Course.ref("test3").create({ name: "test3", value: 10 } as any);
            await Course.ref("test4").create({ name: "test4", value: 1 } as any);
            // An update of an object out of the results sends nothing either
            await Course.ref("test4").patch({ name: "test4b" } as any);
          } else if (i === 3) {
            assert.deepStrictEqual(names, ["test", "test2b", "test3"]);
            await Course.ref("test").delete();
          } else {
            assert.deepStrictEqual(names, ["test2b", "test3"]);
            return true;
          }
        }
      );
    } finally {
      await client.dispose();
    }
  }

  @test
  async bodyThatCannotBeReadIsNotAnEmptyOne() {
    const url = (await this.wsUrl()).replace(/^ws/, "http");
    const post = async (body: string, type = "application/json") => {
      const started = Date.now();
      const res = await fetch(url, { method: "POST", headers: { "content-type": type }, body });
      assert.ok(Date.now() - started < 1000);
      return res.status;
    };
    assert.strictEqual(await post(JSON.stringify({ query: "{ __typename }" })), 200);
    assert.strictEqual(await post(JSON.stringify({ query: "{ __typename }", padding: "a".repeat(200000) })), 413);
    assert.strictEqual(await post("{}", "application/json; charset=unknown"), 415);
    assert.strictEqual(await post("{"), 400);
  }

  @test
  async anOversizedMessageOnlyClosesItsSocket() {
    const url = await this.wsUrl();
    const open = async () => {
      const socket = new WebSocket(url, "graphql-transport-ws");
      await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
      return socket;
    };
    const other = await open();
    const socket = await open();
    const closed = new Promise<number>(resolve => socket.once("close", resolve));
    socket.on("error", () => {});
    // Before the connection is even initialized
    socket.send(JSON.stringify({ type: "connection_init", payload: { padding: "a".repeat(1024 * 1024) } }));
    assert.strictEqual(await closed, 1009);
    // The server still answers, on the other sockets too
    const answer = new Promise<any>(resolve => other.once("message", data => resolve(JSON.parse(String(data)))));
    other.send(JSON.stringify({ type: "connection_init" }));
    assert.strictEqual((await answer).type, "connection_ack");
    other.close();
    const res = await fetch(url.replace(/^ws/, "http"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ __typename }" })
    });
    assert.strictEqual(res.status, 200);
  }

  @test
  async socketOperationsAreLimited() {
    await Teacher.ref("t1").create({ name: "teacher" } as any);
    await Course.ref("c1").create({ name: "one", teacher: "t1" } as any);
    const client = await this.client("test");
    const aliases = (count: number) =>
      `{ ${Array.from({ length: count }, (_, i) => `a${i}: Course(uuid: "c1") { name }`).join(" ")} }`;
    const run = async (query: string) => {
      for await (const { data, errors } of client.iterate({ query })) {
        return { data, codes: errors?.map(error => error.extensions?.code) };
      }
    };
    try {
      // Same answer as over HTTP: what fits in the limit is read, the rest refused
      for (const count of [5, 6]) {
        const http = await this.gql(aliases(count), "test");
        const codes = count === 5 ? undefined : ["TOO_MANY_OPERATIONS"];
        assert.deepStrictEqual(
          http.errors?.map(error => error.extensions.code),
          codes
        );
        // Two operations of the same socket, at the same time: each one has its own limit
        for (const answer of await Promise.all([run(aliases(count)), run(aliases(count))])) {
          assert.deepStrictEqual(answer, { data: http.data, codes });
        }
      }
      // The events of a subscription do not add up
      let seen = 0;
      await this.subscribe(client, `subscription { Course(uuid: "c1") { name teacher { name } } }`, async (data, i) => {
        assert.strictEqual(data.Course.teacher.name, "teacher");
        seen = i;
        if (i === 15) return true;
        await Course.ref("c1").patch({ name: `name ${i}` } as any);
      });
      assert.strictEqual(seen, 15);
    } finally {
      await client.dispose();
    }
  }

  /**
   * A socket, and the sockets of a user, run a bounded number of subscriptions at the same time
   */
  @test
  async socketSubscriptionsAreBounded() {
    await Course.ref("c1").create({ name: "one" } as any);
    const subscription = { query: `subscription { Course(uuid: "c1") { name } }` };
    const open = async (client: ReturnType<typeof createClient>) => {
      const iterator = client.iterate(subscription);
      try {
        const first = await iterator.next();
        return { iterator, name: (first.value as any)?.data?.Course?.name };
      } catch (errors) {
        return { iterator, codes: (errors as any[]).map(error => error.extensions?.code), message: errors[0].message };
      }
    };
    const service: any = this.service;
    const clients = [await this.client("test"), await this.client("test"), await this.client(), await this.client()];
    try {
      assert.deepStrictEqual(await changeParameters({ GraphQL: { limits: { socketOperations: 2 } } }), []);
      const [first, second] = [await open(clients[0]), await open(clients[0])];
      assert.deepStrictEqual([first.name, second.name], ["one", "one"]);
      // One more is refused, the socket and its subscriptions go on
      const third = await open(clients[0]);
      assert.deepStrictEqual(third.codes, ["TOO_MANY_SUBSCRIPTIONS"]);
      assert.match(third.message, /at most 2 operations/);
      await Course.ref("c1").patch({ name: "two" } as any);
      assert.strictEqual(((await first.iterator.next()).value as any).data.Course.name, "two");
      // A completed subscription leaves its place
      await second.iterator.return!();
      for (let i = 0; i < 100 && (await open(clients[0])).name !== "two"; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.strictEqual(service.userSockets.get("user:test").size, 1);

      // The sockets of a user are added up, the ones without user are added up for their address
      const limits = { userOperations: 3, addressOperations: 5 };
      assert.deepStrictEqual(await changeParameters({ GraphQL: { limits } }), []);
      assert.strictEqual((await open(clients[1])).name, "two");
      assert.deepStrictEqual((await open(clients[1])).codes, ["TOO_MANY_SUBSCRIPTIONS"]);
      assert.strictEqual(service.userSockets.get("user:test").size, 2);
      for (let i = 0; i < 3; i++) assert.strictEqual((await open(clients[2])).name, "two");
      for (let i = 0; i < 2; i++) assert.strictEqual((await open(clients[3])).name, "two");
      const sixth = await open(clients[3]);
      assert.deepStrictEqual(sixth.codes, ["TOO_MANY_SUBSCRIPTIONS"]);
      assert.match(sixth.message, /opened without user from an address run at most 5 operations/);
      assert.deepStrictEqual([...service.userSockets.keys()], ["user:test", "address:127.0.0.1"]);
      assert.strictEqual(service.userSockets.get("address:127.0.0.1").size, 2);
      // The sockets whose address is not known are added up together
      const unknown = { subscriptions: { one: {} } };
      assert.strictEqual(service.refuseSocketOperation(unknown), undefined);
      assert.strictEqual(service.userSockets.get("address:").size, 1);
      service.forgetSocket(unknown);
      assert.strictEqual(service.userSockets.has("address:"), false);

      // The node opens a bounded number of sockets, whoever asks
      assert.deepStrictEqual(await changeParameters({ GraphQL: { limits: { ...limits, sockets: 4 } } }), []);
      const refused = new WebSocket(await this.wsUrl(), "graphql-transport-ws");
      refused.on("error", () => {});
      const status = await new Promise(resolve =>
        refused.once("unexpected-response", (_req, res) => resolve(res.statusCode)).once("open", () => resolve("open"))
      );
      refused.terminate();
      assert.strictEqual(status, 503);
      await clients.pop()!.dispose();
      for (let i = 0; i < 100 && service.wss.clients.size > 3; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const accepted = new WebSocket(await this.wsUrl(), "graphql-transport-ws");
      await new Promise((resolve, reject) => accepted.once("open", resolve).once("error", reject));
      accepted.close();
    } finally {
      await Promise.all(clients.map(client => client.dispose()));
      await changeParameters({});
    }
    // A closed socket is forgotten
    for (let i = 0; i < 100 && service.userSockets.size; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.strictEqual(service.userSockets.size, 0);
  }

  @test
  async theStepsOfASubscriptionAreCountedPerEvent() {
    await Classroom.ref("room").create({ name: "room" } as any);
    await Course.ref("c1").create({ name: "a".repeat(100), classroom: "room" } as any);
    const client = await this.client("test");
    const maxSteps = getQueryLimits().maxSteps;
    const subscription = `subscription { Classroom(uuid: "room") { name courses(query: "name LIKE '%a%b%'") { results { name } } } }`;
    try {
      // Enough for several events, and for none of them twenty times
      setQueryLimits({ maxSteps: 2000 });
      let seen = 0;
      await this.subscribe(client, subscription, async (data, i) => {
        assert.deepStrictEqual(data.Classroom.courses.results, []);
        seen = i;
        if (i === 40) return true;
        await Classroom.ref("room").patch({ name: `room ${i}` } as any);
      });
      assert.strictEqual(seen, 40);
      // One event is still bounded
      setQueryLimits({ maxSteps: 50 });
      assert.match(await this.refusal(() => this.subscribe(client, subscription, () => true)), /more than 50 steps/);
    } finally {
      setQueryLimits({ maxSteps });
      await client.dispose();
    }
  }

  @test
  async rootListsCountAsOperations() {
    await Course.ref("c1").create({ name: "one" } as any);
    const queries = vi.spyOn(this.service, "queryModel");
    const client = await this.client("test");
    const lists = (count: number) =>
      `{ ${Array.from({ length: count }, (_, i) => `a${i}: Courses { results { name } }`).join(" ")} }`;
    try {
      for (const [count, codes] of [
        [10, undefined],
        [12, ["TOO_MANY_OPERATIONS", "TOO_MANY_OPERATIONS"]]
      ] as const) {
        const http = await this.gql(lists(count), "test");
        assert.deepStrictEqual(
          http.errors?.map(error => error.extensions.code),
          codes
        );
        assert.strictEqual(queries.mock.calls.length, 10, "a refused list is not queried");
        queries.mockClear();
        for await (const { data, errors } of client.iterate({ query: lists(count) })) {
          assert.deepStrictEqual(
            { data, codes: errors?.map(error => error.extensions?.code) },
            { data: http.data, codes }
          );
        }
        assert.strictEqual(queries.mock.calls.length, 10);
        queries.mockClear();
      }
    } finally {
      queries.mockRestore();
      await client.dispose();
    }
  }

  @test
  async mutationsAndRelationQueriesCountAsOperations() {
    this.service.parameters.maxOperationsPerRequest = 3;
    const client = await this.client("test");
    const codes = (errors: any) => errors?.map((error: any) => error.extensions.code);
    const aliases = (field: string, count = 5) => Array.from({ length: count }, (_, i) => `a${i}: ${field}`).join(" ");
    const refused = Array(2).fill("TOO_MANY_OPERATIONS");
    const store: any = Classroom.getRepository();
    const [creates, reads, deletes] = [vi.spyOn(store, "create"), vi.spyOn(store, "get"), vi.spyOn(store, "delete")];
    const relations = vi.spyOn(this.service, "queryRelated");
    try {
      // Refused mutations count too: an anonymous caller does not get more reads
      await Classroom.ref("room").create({ name: "room" } as any);
      reads.mockClear();
      const update = `mutation { ${aliases(`updateClassroom(uuid: "room", Classroom: { name: "x" }) { name }`)} }`;
      const anonymous = await this.gql(update);
      assert.deepStrictEqual(codes(anonymous.errors).slice(3), refused);
      const single = reads.mock.calls.length;
      assert.ok(single > 0);
      reads.mockClear();
      await this.gql(`mutation { ${aliases(`updateClassroom(uuid: "room", Classroom: { name: "x" }) { name }`, 3)} }`);
      assert.strictEqual(single, reads.mock.calls.length, "a mutation over the limit reads nothing");
      creates.mockClear();
      const create = `mutation { ${aliases(`createClassroom(Classroom: { name: "new" }) { name }`)} }`;
      assert.deepStrictEqual(codes((await this.gql(create, "test")).errors), refused);
      assert.strictEqual(creates.mock.calls.length, 3);
      creates.mockClear();
      for await (const { errors } of client.iterate({ query: create })) {
        assert.deepStrictEqual(codes(errors), refused);
      }
      assert.strictEqual(creates.mock.calls.length, 3);
      deletes.mockClear();
      await this.gql(`mutation { ${aliases(`deleteClassroom(uuid: "room") { success }`)} }`, "test");
      assert.ok(deletes.mock.calls.length <= 3);
      // A relation query counts before it runs, then its results: one for the parent leaves two
      const { users } = await this.seed();
      const relation = await this.gql(
        `{ Me { ${aliases(`computers(query: "name = 'none'") { results { name } }`)} } }`,
        users[1].uuid
      );
      assert.deepStrictEqual(codes(relation.errors), Array(3).fill("TOO_MANY_OPERATIONS"));
      assert.strictEqual(relations.mock.calls.length, 2);
    } finally {
      for (const spy of [creates, reads, deletes, relations]) spy.mockRestore();
      await client.dispose();
    }
  }

  /**
   * A parameter that the service reads when it starts is read in a `parameters.with()` callback, or is listed here: its
   * change is applied with a warning
   */
  @test
  whatIsOnlyReadAtTheStart() {
    // The schema is generated once
    assert.deepStrictEqual(getStartReads("GraphQL"), [
      "exposeMe",
      "exposeOperations",
      "globalSubscription",
      "models",
      "nameTransfomer",
      "operationNaming",
      "operations",
      "queryMethod",
      "url",
      "userModel"
    ]);
  }

  @test
  async anExclusionByAChangeIsReported() {
    const warning = (names: string, more = "") =>
      `WARN GraphQL may only use the new value of ${names} once the application restarts: ` +
      `it read it at its start, outside a parameters.with() callback${more}`;
    try {
      assert.deepStrictEqual(await changeParameters({ GraphQL: { operations: ["*", "!Person.Get"] } }), [
        warning("operations", ": an operation that it excludes is still served until then")
      ]);
      await changeParameters({});
      assert.deepStrictEqual(await changeParameters({ GraphQL: { exposeOperations: ["*", "!Person.Get"] } }), [
        warning("exposeOperations", ": an operation that it excludes is still served until then")
      ]);
    } finally {
      await changeParameters({});
    }
  }

  @test
  async theLimitsFollowTheConfiguration() {
    const query = `{ a: Me { name } b: Me { name } c: Me { name } }`;
    const codes = async (text = query) => (await this.gql(text, "test")).errors?.map((e: any) => e.extensions?.code);
    const refused = async (limits: any, text?: string) => {
      assert.deepStrictEqual(await changeParameters({ GraphQL: { limits } }), []);
      return (await this.gql(text ?? query, "test")).errors?.[0].message;
    };
    try {
      await Person.ref("test").create({ name: "test" } as any);
      assert.strictEqual(await codes(), undefined);
      assert.deepStrictEqual(await changeParameters({ GraphQL: { maxOperationsPerRequest: 2 } }), []);
      assert.deepStrictEqual(await codes(), ["TOO_MANY_OPERATIONS"]);
      assert.match(await refused({ depth: 1 }), /nested deeper than the limit of 1/);
      assert.match(await refused({ responseSize: 10 }), /larger than the limit of 10 bytes/);
      await assert.rejects(() => refused({ requestSize: 10 }), /Request oversized/);
      await changeParameters({});
      assert.strictEqual(await codes(), undefined);
    } finally {
      await changeParameters({});
    }
  }

  @test
  async aggregateFieldsCountAsOperations() {
    await Teacher.ref("t1").create({ name: "teacher" } as any);
    await Course.ref("c1").create({ name: "one", teacher: "t1" } as any);
    const objects = vi.spyOn(this.service, "registerAsyncIterator");
    const lists = vi.spyOn(this.service, "registerAsyncIteratorQuery");
    const client = await this.client("test");
    const refused = async (fields: string, code: string) => {
      for await (const { errors } of client.iterate({ query: `subscription { Aggregate { ${fields} } }` })) {
        assert.deepStrictEqual(
          errors?.map(error => error.extensions?.code),
          [code]
        );
      }
      assert.strictEqual(objects.mock.calls.length + lists.mock.calls.length, 0, "nothing was opened");
    };
    const limit = this.service.parameters.maxOperationsPerRequest;
    try {
      this.service.parameters.maxOperationsPerRequest = 2;
      // Only one subscription per field is merged: the same field again is refused, whatever its alias
      await refused(`a: Course(uuid: "c1") { name } b: Course(uuid: "c2") { name }`, "BAD_USER_INPUT");
      await refused(`Course(uuid: "c1") { name } Courses { results { name } } Me { name }`, "TOO_MANY_OPERATIONS");
      // Opening the subscriptions takes nothing from the budget of the first event
      await this.subscribe(
        client,
        `subscription { Aggregate { __typename Course(uuid: "c1") { name teacher { name } } Courses { results { name } } } }`,
        data => {
          if (!data.Aggregate.Course) return false;
          assert.deepStrictEqual(data.Aggregate.Course, { name: "one", teacher: { name: "teacher" } });
          return true;
        }
      );
      assert.strictEqual(objects.mock.calls.length + lists.mock.calls.length, 2);
    } finally {
      this.service.parameters.maxOperationsPerRequest = limit;
      objects.mockRestore();
      lists.mockRestore();
      await client.dispose();
    }
  }

  @test
  async meSubscription() {
    // Without authentication
    const anonymous = await this.client();
    try {
      assert.strictEqual(
        await this.refusal(() => this.subscribe(anonymous, `subscription { Me { name } }`, () => true)),
        "Permission denied"
      );
      assert.strictEqual(
        await this.refusal(() => this.subscribe(anonymous, `subscription { MeEvents { logout } }`, () => true)),
        "Permission denied"
      );
    } finally {
      await anonymous.dispose();
    }
    // With a session cookie
    await Person.ref("test").create({ name: "plop" } as any);
    const client = await this.client("test");
    try {
      await this.subscribe(client, `subscription { Me { name } }`, async (data, i) => {
        if (i === 1) {
          assert.strictEqual(data.Me.name, "plop");
          await Person.ref("test").patch({ name: "plop2" } as any);
        } else {
          assert.strictEqual(data.Me.name, "plop2");
          return true;
        }
      });
      // The events of the user
      await this.subscribe(client, `subscription { MeEvents { logout } }`, async (data, i) => {
        if (i === 1) {
          await useRepository(Person as any).emit("logout" as any, { object_id: "test", reason: "bye" } as any);
        } else {
          assert.strictEqual(data.MeEvents.logout.reason, "bye");
          return true;
        }
      });
    } finally {
      await client.dispose();
    }
  }

  @test
  async eventSubscriptions() {
    await Course.ref("test3").create({ name: "test3" } as any);
    const client = await this.client();
    const emit = (event: string, data: any) => useRepository(Course as any).emit(event as any, data);
    try {
      // The events of an object, then of the class of objects
      await this.subscribe(client, `subscription { CourseEvents(uuid:"test3") { test test4 } }`, async (data, i) => {
        if (i === 1) {
          // The first value is the empty initial one
          await emit("test", { object_id: "other", type: "ignored" });
          await emit("test", { object_id: "test3", type: "first" });
        } else if (i === 2) {
          assert.deepStrictEqual(data.CourseEvents.test, { object_id: "test3", type: "first" });
          await emit("test4", { object_id: "test3", type: "second" });
        } else {
          assert.deepStrictEqual(data.CourseEvents.test4, { object_id: "test3", type: "second" });
          return true;
        }
      });
      // An object that does not exist cannot be listened to
      await assert.rejects(
        this.subscribe(client, `subscription { CourseEvents(uuid:"nope") { test } }`, () => true),
        (err: any) => (Array.isArray(err) ? err[0] : err).message === "Object not found"
      );
      // The class of objects sends the subscribed events of every object, with the time of the latest one
      const before = Date.now();
      await Course.ref("another").create({ name: "another" } as any);
      await Course.ref("hidden").create({ name: "secret" } as any);
      const received: any[] = [];
      await this.subscribe(client, `subscription { CoursesEvents { test2 latestEventTime } }`, async (data, i) => {
        if (i === 1) {
          // Not subscribed: nothing is sent for it
          await emit("test", { object_id: "another", type: "unsubscribed" });
          // The subscriber cannot read "hidden": its event is never delivered, nor is an unknown object's
          await emit("test2", { object_id: "hidden", type: "denied" });
          await emit("test2", { object_id: "unknown", type: "gone" });
          await emit("test2", { object_id: "another", type: "class" });
        } else {
          received.push(data.CoursesEvents.test2);
          assert.ok(data.CoursesEvents.latestEventTime >= before);
          // Bounded wait for a late event of the denied objects
          await new Promise(resolve => setTimeout(resolve, 100));
          return true;
        }
      });
      assert.deepStrictEqual(received, [{ object_id: "another", type: "class" }]);
    } finally {
      await client.dispose();
    }
    // The default store refuses to send events to clients
    const denied = await this.client();
    try {
      assert.strictEqual(
        await this.refusal(() =>
          this.subscribe(denied, `subscription { TeacherEvents(uuid:"t1") { ping } }`, () => true)
        ),
        "Object not found"
      );
      await Teacher.ref("t1").create({ name: "teacher" } as any);
      const logged = await this.client("test");
      try {
        assert.strictEqual(
          await this.refusal(() =>
            this.subscribe(logged, `subscription { TeacherEvents(uuid:"t1") { ping } }`, () => true)
          ),
          "Permission denied"
        );
      } finally {
        await logged.dispose();
      }
    } finally {
      await denied.dispose();
    }
  }

  @test
  async serviceEventsSubscription() {
    const client = await this.client();
    try {
      const fake = useService("Fake" as any) as any;
      await this.subscribe(client, `subscription { FakeEvents { test } }`, async (data, i) => {
        if (i === 1) {
          // The service emits a payload that is not the event name
          setTimeout(() => fake.emit("test", { test: { count: 3 }, other: "hidden" }), 10);
        } else {
          // The emitted payload is the FakeEvents object: only the subscribed fields are selected from it
          assert.deepStrictEqual(data.FakeEvents, { test: { count: 3 } });
          return true;
        }
      });
    } finally {
      await client.dispose();
    }
  }

  @test
  async aggregateSubscription() {
    await Person.ref("test").create({ name: "plop" } as any);
    await Course.ref("test2").create({ name: "test2", value: 10 } as any);
    await Course.ref("test3").create({ name: "test3" } as any);
    const client = await this.client("test");
    const emit = (event: string, data: any, model: any) => useRepository(model).emit(event as any, data);
    let stage = 0;
    try {
      await this.subscribe(
        client,
        `subscription { Aggregate { Me { name } Courses(query:"value=10") { results { name uuid } } Course(uuid:"test2") { uuid name } CourseEvents(uuid:"test3") { test test4 } MeEvents { logout } } }`,
        // The sources are merged as they answer: the steps follow what the aggregate holds, not the event count
        async (data, i) => {
          const aggregate = data.Aggregate;
          if (i === 1) {
            assert.strictEqual(aggregate.Me.name, "plop");
            await Course.ref("test2").patch({ name: "test2c" } as any);
            stage = 1;
          } else if (stage === 1 && aggregate.Course?.name === "test2c") {
            stage = 2;
            await emit("logout", { object_id: "test", reason: "bye" }, Person);
          } else if (stage === 2 && aggregate.MeEvents?.logout?.reason === "bye") {
            stage = 3;
            await emit("test", { object_id: "test3", type: "test1" }, Course);
          } else if (stage === 3 && aggregate.CourseEvents?.test) {
            assert.deepStrictEqual(aggregate.CourseEvents.test, { object_id: "test3", type: "test1" });
            stage = 4;
            await emit("test4", { object_id: "test3", type: "test4" }, Course);
          } else if (stage === 4 && aggregate.CourseEvents?.test4) {
            assert.deepStrictEqual(aggregate.CourseEvents.test4, { object_id: "test3", type: "test4" });
            assert.ok(aggregate.Courses.results.some(c => c.name === "test2c"));
            return true;
          }
        }
      );
    } finally {
      await client.dispose();
    }
  }

  @test
  async aggregateSubscriptionWithANullArgument() {
    await Course.ref("test").create({ name: "test" } as any);
    const client = await this.client();
    try {
      // Only literal values are passed to the merged subscriptions: a null query is no query
      await this.subscribe(client, `subscription { Aggregate { Courses(query: null) { results { name } } } }`, data => {
        assert.deepStrictEqual(
          data.Aggregate.Courses.results.map(c => c.name),
          ["test"]
        );
        return true;
      });
    } finally {
      await client.dispose();
    }
  }

  @test
  async objectIteratorIsNamedAfterTheModelByDefault() {
    await Course.ref("test").create({ name: "test" } as any);
    const iterator = await this.service.registerAsyncIterator(Course as any, "test", await this.newContext());
    try {
      const first = await iterator.next();
      assert.deepStrictEqual(Object.keys(first.value), ["WebdaDemo/Course"]);
      assert.strictEqual(first.value["WebdaDemo/Course"].name, "test");
    } finally {
      await iterator.return?.();
    }
  }

  @test
  async mappedObjectWithoutKeyIsLeftOut() {
    const context = await this.newContext();
    context.setExtension("graphql", { count: 0 });
    // There is no key to load the object with: answered like a missing one
    assert.strictEqual(await this.service.loadListedInstance({ name: "orphan" }, Computer as any, context), null);
    assert.strictEqual(context.getExtension<any>("graphql").count, 1);
  }

  @test
  async schemaVariants() {
    // The user model is not exposed: no Me
    const parameters = this.service.parameters;
    parameters.userModel = "Nobody";
    try {
      const app = useApplication();
      app.addModel("WebdaDemo/Nobody", class Nobody extends CoreModel {});
      this.service.generateSchema();
      assert.ok(!("Me" in this.service.schema.getQueryType().getFields()));
      assert.ok(!("Me" in this.service.schema.getSubscriptionType().getFields()));
    } finally {
      parameters.userModel = "Person";
      this.service.generateSchema();
    }
    assert.ok("Me" in this.service.schema.getQueryType().getFields());
    // A model can be excluded
    const { models } = parameters;
    parameters.models = [...models, "!WebdaDemo/Computer"];
    try {
      this.service.generateSchema();
      assert.ok(!("Computer" in this.service.schema.getQueryType().getFields()));
      assert.ok("Course" in this.service.schema.getQueryType().getFields());
    } finally {
      parameters.models = models;
      this.service.generateSchema();
    }
    // Schemas that need a default type
    assert.ok(this.service.getGraphQLSchemaFromSchema({ type: "array", items: { type: "null" } }, "plop"));

    // Plain object in services without getClientEvents is skipped
    const services = this.webda.getServices() as any;
    services.PlainObjectService = {};
    try {
      this.service.generateSchema();
    } finally {
      delete services.PlainObjectService;
    }

    // getCurrentUserModel throws if user is missing or not a registered model
    await assert.rejects(
      () =>
        (this.service as any).getCurrentUserModel({
          getCurrentUser: async () => undefined
        }),
      /not found/
    );
    await assert.rejects(
      () =>
        (this.service as any).getCurrentUserModel({
          getCurrentUser: async () => ({})
        }),
      /Current user model is not registered/
    );

    // assertFilterQuery refuses a query that does not parse, as the input of the query operation is
    assert.throws(
      () => this.service.assertFilterQuery("INVALID >>> QUERY"),
      (err: any) => err.extensions.code === "BAD_USER_INPUT" && err.message === "Query syntax error"
    );

    // endpoint throws if handler is not initialized
    const savedHandler = this.service.handler;
    this.service.handler = undefined;
    try {
      await assert.rejects(
        () => this.service.endpoint(new WebContext(new HttpContext("localhost", "POST", "/graphql"))),
        /GraphQL service is not initialized/
      );
    } finally {
      this.service.handler = savedHandler;
    }
  }

  @test
  async modelFieldsLeaveOutTheCrudAModelDefines() {
    const fields = this.service.modelFields["WebdaDemo/Course"];
    assert.deepStrictEqual(fields, {
      type: "Course",
      get: "Course",
      key: "uuid",
      query: "Courses",
      create: "createCourse",
      update: "updateCourse",
      delete: "deleteCourse"
    });
    // A model with its own create, update and delete actions: no CRUD mutation for them
    const app = useApplication();
    const id = "WebdaDemo/Ledger";
    const schema = { type: "object", properties: { uuid: { type: "string" } } };
    app.getSchemas()[id] = <any>schema;
    app.addModel(id, class Ledger extends CoreModel {}, {
      Identifier: id,
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      PrimaryKey: ["uuid"],
      Events: [],
      Schemas: { Input: <any>schema },
      Actions: <any>{ create: {}, update: {}, delete: {} },
      Import: "",
      Plural: "Ledgers",
      Reflection: {}
    });
    const handler = this.service.handler;
    try {
      this.service.generateSchema();
      assert.deepStrictEqual(this.service.modelFields[id], {
        type: "Ledger",
        get: "Ledger",
        key: "uuid",
        query: "Ledgers"
      });
      const mutations = this.service.schema.getMutationType().getFields();
      assert.ok(!("createLedger" in mutations) && !("updateLedger" in mutations) && !("deleteLedger" in mutations));
      // Regenerated after init: the handlers serve the new schema
      assert.notStrictEqual(this.service.handler, handler);
    } finally {
      delete app.getSchemas()[id];
      this.service.generateSchema();
    }
    assert.strictEqual(this.service.modelFields[id], undefined);
  }

  @test
  async socketMessagesRunAsTheCaller() {
    // Its own repository: a subscription left by another test still listens to the previous one
    const previous = useRepository(Course as any);
    const repository: any = new EventRepository(Course, ["uuid"], new MemoryRepository(Course, ["uuid"]));
    registerRepository(Course, repository);
    await Course.ref("c1").create({ name: "one", value: 10 } as any);
    const client = await this.client("test");
    const other = new WebContext(new HttpContext("localhost", "GET", "/"));
    other.setSession(Object.assign(new Session(), { userId: "other" }));
    const { canAct } = Course;
    const { get } = repository;
    /** Who the current context is, each time an object is read or its access checked */
    let callers: string[] = [];
    const record = () =>
      callers.push(useContext().isGlobalContext() ? "system" : (useContext().getCurrentUserId() ?? "nobody"));
    Course.canAct = (...args) => {
      record();
      return canAct.apply(Course, args);
    };
    repository.get = function recordedGet(...args: any[]) {
      record();
      return get.apply(this, args);
    };
    try {
      for (const query of [
        `{ Course(uuid: "c1") { name } }`,
        `{ Courses(query: "value = 10") { results { name } } }`
      ]) {
        callers = [];
        await this.subscribe(client, query, () => true);
        assert.deepStrictEqual([...new Set(callers)], ["test"], query);
      }
      // An event is handled as the subscriber too, not as the one who changed the object
      const change = (run: () => Promise<any>) => {
        callers = [];
        return runWithContext(other, run);
      };
      for (const [query, run] of [
        [`subscription { Course(uuid: "c1") { name } }`, () => Course.ref("c1").patch({ name: "two" } as any)],
        [
          `subscription { Courses(query: "value = 10") { results { name } } }`,
          () => Course.ref("c2").create({ name: "three", value: 10 } as any)
        ],
        [`subscription { CoursesEvents { test } }`, () => repository.emit("test", { object_id: "c1", type: "changed" })]
      ] as [string, () => Promise<any>][]) {
        await this.subscribe(client, query, async (_data, i) => {
          if (i > 1) return true;
          await change(run);
        });
        assert.deepStrictEqual([...new Set(callers)], ["test"], query);
      }
    } finally {
      Course.canAct = canAct;
      registerRepository(Course, previous as any);
      await client.dispose();
    }
  }

  @test
  async introspectionFollowsGraphiQL() {
    // Outside of the debug mode nobody reads the schema, and the errors do not name its fields
    assert.strictEqual((this.service as any).isIntrospectionAllowed(), false);
    let result = await this.gql(`{ __schema { types { name } } }`);
    assert.strictEqual(result.data, undefined);
    assert.match(result.errors[0].message, /introspection has been disabled/);
    result = await this.gql(`{ Teachr(uuid: "t1") { name } }`);
    assert.strictEqual(result.errors[0].message, 'Cannot query field "Teachr" on type "Query".');
    assert.strictEqual((await this.gql(`{ __typename }`)).data.__typename, "Query");
    // A WebSocket message is limited like a request body
    assert.strictEqual(this.service.wss.options.maxPayload, 1024 * 1024);
    try {
      assert.deepStrictEqual(await changeParameters({ GraphQL: { limits: { messageSize: 2048 } } }), []);
      assert.strictEqual(this.service.wss.options.maxPayload, 2048);
    } finally {
      await changeParameters({});
    }
    assert.strictEqual(this.service.wss.options.maxPayload, 1024 * 1024);
    assert.strictEqual(GraphQLService.createConfiguration({ limits: { depth: 5 } }).limits.depth, 5);
    assert.strictEqual(GraphQLService.createConfiguration({}).limits.fields, 1000);
  }

  @test
  async socketWithoutCallerIsClosed() {
    // The messages of a socket nobody authenticated are refused, not run as the application itself
    const socket: any = new EventEmitter();
    socket.protocol = "graphql-transport-ws";
    const answered = new Promise<any[]>(resolve => {
      socket.send = (data: string) => resolve([data]);
      socket.close = (...args: any[]) => resolve(args);
    });
    this.service.wss.emit("connection", socket, {} as any);
    socket.emit("message", JSON.stringify({ type: "connection_init" }));
    assert.deepStrictEqual(await answered, [CloseCode.InternalServerError, "Internal server error"]);
    socket.emit("close", 1011, "Internal server error");
  }

  @test
  async socketWithoutWebdaContext() {
    // A socket whose upgrade request carries no Webda context runs its operations with an empty context
    const sent: any[] = [];
    let receive: (data: string) => Promise<void>;
    let answered: () => void;
    const done = new Promise<void>(resolve => (answered = resolve));
    const closed = this.service.wsHandler.opened(
      {
        protocol: "graphql-transport-ws",
        send: async data => {
          const message = JSON.parse(data);
          sent.push(message);
          if (message.type === "complete") answered();
        },
        close: () => {},
        onMessage: cb => {
          receive = cb;
        }
      },
      <any>{}
    );
    await receive(JSON.stringify({ type: "connection_init" }));
    await receive(JSON.stringify({ type: "subscribe", id: "1", payload: { query: "{ __typename }" } }));
    await done;
    closed(1000, "done");
    assert.deepStrictEqual(
      sent.map(m => m.type),
      ["connection_ack", "next", "complete"]
    );
    assert.deepStrictEqual(sent[1].payload, { data: { __typename: "Query" } });
    // Empty key short-circuits sanitizeKey without querying permissions
    assert.strictEqual(await (this.service as any).sanitizeKey(null, "", null), "");
  }
}

describe("GraphQL scalars", () => {
  it("serializes and parses Long", () => {
    GraphQLLong.parseValue("12344444");
    assert.throws(() => GraphQLLong.parseValue(""));
    assert.throws(() => GraphQLLong.parseValue("123456789012345678901234567890"), /Long cannot represent/);
    assert.strictEqual(GraphQLLong.parseLiteral(<any>{ kind: Kind.BOOLEAN }), null);
    assert.strictEqual(GraphQLLong.parseLiteral(<any>{ kind: Kind.INT, value: "−9007199254740992" }), null);
    assert.strictEqual(GraphQLLong.parseLiteral(<any>{ kind: Kind.INT, value: "9007199254740992" }), null);
    assert.strictEqual(GraphQLLong.parseLiteral(<any>{ kind: Kind.INT, value: "12345" }), 12345);
  });

  it("serializes and parses Date", () => {
    assert.ok(DateScalar.parseValue("2020-01-01T00:00:00.000Z") instanceof Date);
    assert.throws(() => DateScalar.parseValue(12), /GraphQL Date Scalar parser expected a `string`/);
    assert.throws(() => DateScalar.serialize("test"), /GraphQL Date Scalar serializer expected a `Date` object/);
    // Stores serializing to JSON return dates as ISO strings or timestamps
    assert.strictEqual(DateScalar.serialize("2020-01-01T00:00:00.000Z"), "2020-01-01T00:00:00.000Z");
    assert.strictEqual(DateScalar.serialize("2020-01-01T01:00:00+01:00"), "2020-01-01T00:00:00.000Z");
    assert.strictEqual(DateScalar.serialize(1577836800000), "2020-01-01T00:00:00.000Z");
    assert.throws(
      () => DateScalar.serialize(new Date("test")),
      /GraphQL Date Scalar serializer expected a `Date` object/
    );
    assert.throws(() => DateScalar.serialize({}), /GraphQL Date Scalar serializer expected a `Date` object/);
    assert.ok(DateScalar.parseLiteral({ kind: Kind.STRING, value: "2020-01-01T00:00:00.000Z" }) instanceof Date);
    assert.strictEqual(DateScalar.parseLiteral({ kind: Kind.INT, value: "2020-01-01T00:00:00.000Z" }), null);
  });
});
