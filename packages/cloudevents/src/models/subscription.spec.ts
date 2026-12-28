import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CloudEvent } from "cloudevents";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { FiltersHelper } from "./filters/index.js";
import { SubscriptionMixIn } from "./subscription.js";

const PORT = 21910;

/**
 * A subscription with the default sink policy: `https` to public addresses
 */
class Subscription extends SubscriptionMixIn(Object) {}

/**
 * A subscription allowed to deliver to the loopback test server, to its owner only
 */
class LocalSubscription extends SubscriptionMixIn(Object) {
  owner?: string;

  /**
   * @override
   */
  getSinkPolicy() {
    return { protocols: ["http:"], allowedNetworks: ["127.0.0.0/8"] };
  }

  /**
   * @override
   */
  async canReceive(event: CloudEvent): Promise<boolean> {
    return !this.owner || (event.data as any)?.owner === this.owner;
  }
}

let server: Server;
let hits: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[] = [];

beforeEach(async () => {
  hits = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => (body += chunk));
    req.on("end", () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url === "/redirect") {
        res.writeHead(307, { location: `http://127.0.0.1:${PORT}/elsewhere` });
      }
      res.end("OK");
    });
  });
  await new Promise<void>(resolve => server.listen(PORT, "127.0.0.1", resolve));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

const source = {
  type: "test",
  source: "unit-test",
  data: {},
  id: "test",
  subject: "plop",
  time: new Date().toISOString(),
  specversion: "1.0"
};

test("Subscription", async () => {
  const subscription = new LocalSubscription();
  Object.assign(subscription, {
    types: ["test", "test2"],
    sink: "test",
    filters: [
      {
        prefix: {
          subject: "test"
        }
      }
    ]
  });
  let event: CloudEvent<any> = new CloudEvent(source);
  expect(subscription.match(event)).toBe(false);
  event = new CloudEvent({ ...source, subject: "test" });
  expect(subscription.match(event)).toBe(true);
  subscription.sink = `http://127.0.0.1:${PORT}`;
  await subscription.emit(event);
  expect(hits.length).toBe(1);
  expect(hits[0].method).toBe("POST");
  expect(hits[0].headers["ce-type"]).toBe("test");
  event = new CloudEvent({ ...source, subject: "test", type: "cloud" });
  expect(subscription.match(event)).toBe(false);
  await subscription.emit(event);
  expect(hits.length).toBe(1);
  subscription.sink = "file:///etc/passwd";
  expect(() => subscription.createEmitter()).toThrow();
  subscription.protocol = "UNKNOWN" as any;
  expect(() => subscription.createEmitter()).toThrow("Unsupported protocol");
});

test("Each subscription has its own filters, sink and settings", async () => {
  const subscribe = (name: string, extra: any = {}) =>
    Object.assign(new LocalSubscription(), {
      sink: `http://127.0.0.1:${PORT}/${name}-sink`,
      filters: [{ exact: { subject: name } }],
      ...extra
    });
  const alice = subscribe("alice");
  const bob = subscribe("bob", {
    protocolsettings: { method: "PUT", headers: { authorization: "Bearer bob-secret", "ce-type": "spoofed" } }
  });
  const carol = subscribe("carol", { filters: [{ sql: "subject LIKE '%o%'" }] });
  const all = subscribe("all", { filters: [] });
  const subscriptions = [alice, bob, carol, all];
  const event = (subject: string) => new CloudEvent({ ...source, id: subject, subject, data: { for: subject } });

  expect(subscriptions.map(s => s.match(event("alice")))).toEqual([true, false, false, true]);
  expect(subscriptions.map(s => s.match(event("bob")))).toEqual([false, true, true, true]);
  expect(subscriptions.map(s => s.match(event("carol")))).toEqual([false, false, true, true]);

  for (const subject of ["alice", "bob", "carol", "dave"]) {
    for (const subscription of subscriptions) {
      await subscription.emit(event(subject));
    }
  }
  const received = (sink: string) =>
    hits
      .filter(hit => hit.url === `/${sink}-sink`)
      .map(hit => JSON.parse(hit.body).for)
      .sort();
  expect(received("alice")).toEqual(["alice"]);
  expect(received("bob")).toEqual(["bob"]);
  expect(received("carol")).toEqual(["bob", "carol"]);
  expect(received("all")).toEqual(["alice", "bob", "carol", "dave"]);
  expect(hits.length).toBe(8);
  // The settings of a subscription go to its own sink only
  for (const hit of hits) {
    const bobs = hit.url === "/bob-sink";
    expect(hit.headers.authorization).toBe(bobs ? "Bearer bob-secret" : undefined);
    expect(hit.method).toBe(bobs ? "PUT" : "POST");
    expect(hit.headers["ce-type"]).toBe("test");
  }

  // A change of the filters or of the sink applies to the next event
  alice.filters = [{ exact: { subject: "dave" } }];
  alice.sink = `http://127.0.0.1:${PORT}/moved-sink`;
  expect(alice.match(event("alice"))).toBe(false);
  await alice.emit(event("alice"));
  await alice.emit(event("dave"));
  expect(received("alice")).toEqual(["alice"]);
  expect(received("moved")).toEqual(["dave"]);
  bob.filters.push({ prefix: { subject: "x" } });
  expect(bob.match(event("bob"))).toBe(false);
  (bob as any).filters = undefined;
  expect(bob.match(event("anything"))).toBe(true);

  // Nothing but the attributes of the subscription is stored with it
  expect(Object.keys(JSON.parse(JSON.stringify(carol))).sort()).toEqual(["filters", "id", "protocol", "sink"]);
});

test("An event reaches only the subscriptions allowed to receive it", async () => {
  const subscribe = (owner: string) =>
    Object.assign(new LocalSubscription(), { owner, sink: `http://127.0.0.1:${PORT}/${owner}`, filters: [] });
  const subscriptions = [subscribe("alice"), subscribe("bob")];
  const event = new CloudEvent({ ...source, data: { owner: "bob" } });
  // Both ask for every event
  expect(subscriptions.map(s => s.match(event))).toEqual([true, true]);
  for (const subscription of subscriptions) {
    await subscription.emit(event);
  }
  expect(hits.map(hit => hit.url)).toEqual(["/bob"]);
  // Without an override every matching event is delivered
  expect(await new Subscription().canReceive(event)).toBe(true);
});

test("A sink is an https URL of a public address by default", async () => {
  const subscription = new Subscription();
  const event = new CloudEvent(source);
  for (const sink of [
    `http://127.0.0.1:${PORT}/internal`,
    `https://127.0.0.1:${PORT}/internal`,
    `https://localhost:${PORT}/internal`,
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/",
    "https://[::1]/",
    "https://user:password@example.com/",
    "http://example.com/",
    "ftp://example.com/",
    "not a url",
    ""
  ]) {
    subscription.sink = sink;
    await expect(subscription.emit(event), sink).rejects.toThrow();
  }
  expect(hits.length).toBe(0);
  subscription.sink = "https://hooks.example.com/events";
  expect(() => subscription.checkSink()).not.toThrow();
  subscription.sink = "https://10.0.0.1/";
  expect(() => subscription.checkSink()).toThrow(/not allowed/);
  // A subscription that does not match is not checked: nothing is sent
  subscription.types = ["other"];
  await subscription.emit(event);
});

test("A redirection of the sink is not followed", async () => {
  const subscription = Object.assign(new LocalSubscription(), { sink: `http://127.0.0.1:${PORT}/redirect` });
  await subscription.emit(new CloudEvent(source));
  expect(hits.map(hit => hit.url)).toEqual(["/redirect"]);
});

test("The event loop runs between two subscriptions", async () => {
  const event = new CloudEvent({ ...source, subject: "a".repeat(60000) });
  let evaluated = 0;
  let turns = 0;
  /**
   * Counts the evaluations
   */
  class Counted extends LocalSubscription {
    /**
     * @override
     */
    match(evt: CloudEvent): boolean {
      evaluated++;
      return super.match(evt);
    }
  }
  const subscriptions = new Array(20)
    .fill(0)
    .map(() => Object.assign(new Counted(), { filters: [{ sql: `subject LIKE '%${"_".repeat(200)}b'` }] }));
  // Another work of the process, that never sees two evaluations in a row
  let most = 0;
  let seen = 0;
  let running = true;
  const other = () => {
    most = Math.max(most, evaluated - seen);
    seen = evaluated;
    turns++;
    if (running) setImmediate(other);
  };
  setImmediate(other);
  await Promise.all(subscriptions.map(s => s.emit(event)));
  for (const subscription of subscriptions) await subscription.emit(event);
  running = false;
  expect(evaluated).toBe(40);
  expect(most).toBe(1);
  expect(turns).toBeGreaterThanOrEqual(40);
  expect(hits.length).toBe(0);
});

test("A definition that is refused is built once and does not stop the others", async () => {
  const build = vi.spyOn(FiltersHelper, "get");
  try {
    const refused = Object.assign(new LocalSubscription(), { filters: [{ unknown: {} } as any] });
    const other = Object.assign(new LocalSubscription(), { sink: `http://127.0.0.1:${PORT}/other` });
    const event = new CloudEvent(source);
    const results = await Promise.allSettled([refused.emit(event), other.emit(event), refused.emit(event)]);
    expect(results.map(r => r.status)).toEqual(["rejected", "fulfilled", "rejected"]);
    expect(hits.map(hit => hit.url)).toEqual(["/other"]);
    const definitions = build.mock.calls.filter(([definition]) => (definition as any).all?.[0]?.unknown);
    expect(definitions.length).toBe(1);
  } finally {
    build.mockRestore();
  }
});

test("A subscription loaded again does not build its filters again", () => {
  const build = vi.spyOn(FiltersHelper, "get");
  const event = new CloudEvent({ ...source, subject: "cached" });
  const built = (filters: any[]) => {
    build.mockClear();
    const matched = Object.assign(new LocalSubscription(), { filters }).match(event);
    return [matched, build.mock.calls.filter(([, depth]) => !depth).length];
  };
  const filler = (name: string) => [{ any: [{ prefix: { subject: `${name}${"x".repeat(15000)}` } }] }];
  try {
    const filters = [{ prefix: { subject: "cach" } }];
    expect(built(filters)).toEqual([true, 1]);
    expect(built(filters)).toEqual([true, 0]);
    expect(built(JSON.parse(JSON.stringify(filters)))).toEqual([true, 0]);
    // The subscription that was built first changes: the other ones keep theirs
    filters[0].prefix.subject = "other";
    expect(built(filters)).toEqual([false, 1]);
    expect(built([{ prefix: { subject: "cach" } }])).toEqual([true, 0]);
    // The definitions kept are bounded: the ones not used leave first
    for (let i = 0; i < 40; i++) {
      built(filler(`${i}-`));
      expect(built([{ prefix: { subject: "cach" } }])).toEqual([true, 0]);
    }
    expect(built(filler("39-"))).toEqual([false, 0]);
    expect(built(filler("0-"))).toEqual([false, 1]);
  } finally {
    build.mockRestore();
  }
});
