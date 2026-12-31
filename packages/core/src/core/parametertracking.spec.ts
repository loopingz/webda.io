import { suite, test } from "@webda/test";
import { State } from "@webda/utils";
import * as assert from "assert";
import { WebdaApplicationTest } from "../test/application.js";
import { useCore, useService } from "./hooks.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { Router } from "../rest/router.service.js";
import { changeParameters, getStartReads } from "../test/parameterchanges.js";

/** Parameters whose names are the ones of what tracks them */
class DoorParameters extends ServiceParameters {
  /** Region that the partner must share */
  region?: string;
  /** Whether it tells the others */
  notify?: boolean;
  /** A version */
  release?: string;
  /** Whether it is open */
  started?: boolean;
  /** Its address */
  url?: string;
  /** Names */
  list?: string[];
  /** What is written on it, from its region when it is not given */
  label?: string;

  /** Its region, as it is shouted */
  get shout(): string | undefined {
    return this.region?.toUpperCase();
  }

  /** @override */
  load(params: any = {}): this {
    super.load(params);
    this.label ??= `door of ${this.region}`;
    return this;
  }
}

/** A service that the core starts */
class Door extends Service<DoorParameters> {
  /** Values of `notify` that the callback saw */
  seen: (boolean | undefined)[] = [];
  /** Number of times what a callback created was released */
  released = 0;
  /** Number of `init()` to fail */
  failures = 0;
  /** Legacy route declaration */
  static routes = { ".": [{ methods: ["GET"], executor: "open" }] };

  /** @override */
  checkDependencies(): void {
    if (this.parameters.region === "none") throw new Error("no region");
  }

  /** @override */
  async init(): Promise<this> {
    await super.init();
    this.parameters.with(params => {
      this.seen.push(params.notify);
      return () => {
        this.released++;
      };
    });
    if (this.failures-- > 0) throw new Error("not yet");
    return this;
  }

  /** Answer a request */
  open(): void {}
}

@suite
class ParameterTrackingTest extends WebdaApplicationTest {
  /** Names of the services of the test */
  added: string[] = [];

  /** @override */
  getTestConfiguration(): any {
    return { parameters: {}, services: {} };
  }

  /** The next test does not change the services of this one */
  async afterEach() {
    const core: any = useCore();
    core.configuration = { ...core.configuration };
    for (const name of this.added.splice(0)) {
      delete core.configuration[name];
      delete core.services[name];
      delete core.applicationConfiguration.services[name];
    }
    delete core.applicationConfiguration.parameters.list;
    await super.afterEach();
  }

  /**
   * Add a service to the application configuration, and have the core start it
   * @param configuration - its configuration
   * @param failures - number of `init()` that fail
   * @returns the service
   */
  async add(configuration: any, failures: number = 0): Promise<Door> {
    const core: any = useCore();
    this.added.push("Door");
    core.applicationConfiguration.services.Door = { type: "Door", ...configuration };
    core.configuration = {
      ...core.configuration,
      Door: { ...core.applicationConfiguration.parameters, type: "Door", ...configuration }
    };
    const door = new Door("Door", new DoorParameters().load(core.configuration.Door));
    door.failures = failures;
    this.registerService(door, "Door");
    door.resolve();
    await core.initService("Door");
    return door;
  }

  @test
  async dependencyChecksAreNotReadsOfTheStart() {
    await this.add({ region: "eu" });
    assert.deepStrictEqual(getStartReads("Door"), []);
    assert.deepStrictEqual(await changeParameters({ Door: { region: "us" } }), []);
  }

  @test
  async aParameterCanHaveTheNameOfWhatTracksIt() {
    const door = await this.add({ notify: false, release: "1.0", started: true });
    assert.deepStrictEqual(door.seen, [false]);
    assert.deepStrictEqual(await changeParameters({ Door: { notify: true, release: "2.0", started: false } }), []);
    assert.deepStrictEqual(door.seen, [false, true]);
    const { notify, release, started } = door.getParameters();
    assert.deepStrictEqual({ notify, release, started }, { notify: true, release: "2.0", started: false });
  }

  @test
  async aFailedInitForgetsItsCallbacks() {
    const door = await this.add({ notify: false }, 1);
    assert.ok((useCore() as any).initErrors.Door);
    // What the failed init() created is released, and its callback does not run with the next one
    assert.strictEqual(door.released, 1);
    await (useCore() as any).initService("Door");
    assert.deepStrictEqual(door.seen, [false, false]);
    await changeParameters({ Door: { notify: true } });
    assert.deepStrictEqual(door.seen, [false, false, true]);
    assert.strictEqual(door.released, 2);
  }

  @test
  async aRouteKeepsItsAddress() {
    const door = await this.add({ url: "/door" });
    assert.deepStrictEqual(getStartReads("Door"), []);
    // The router creates the routes once every service has started
    useService<Router>("Router").discoverRoutes([door]);
    assert.deepStrictEqual(getStartReads("Door"), ["url"]);
    assert.deepStrictEqual(await changeParameters({ Door: { url: "/gate" } }), [
      "WARN Door may only use the new value of url once the application restarts: " +
        "it read it at its start, outside a parameters.with() callback"
    ]);
  }

  @test
  async aListOfTheServiceReplacesTheOneOfTheApplication() {
    (useCore() as any).applicationConfiguration.parameters.list = ["all"];
    const door = await this.add({ list: ["one", "two"] });
    assert.deepStrictEqual(door.getParameters().list, ["one", "two"]);
    await changeParameters({ Door: { list: ["three"] } });
    assert.deepStrictEqual(door.getParameters().list, ["three"]);
  }

  @test
  async changesAreAppliedOneAfterTheOther() {
    const door = await this.add({ release: "1" });
    const events: string[] = [];
    const gates: (() => void)[] = [];
    await door.getParameters().with(async params => {
      const release = params.release;
      events.push(`open ${release}`);
      if (release === "2") await new Promise<void>(resolve => gates.push(resolve));
      return () => {
        events.push(`close ${release}`);
      };
    });
    const core: any = useCore();
    const first = core.updateConfiguration({ services: { Door: { release: "2" } } });
    // It is compared with what the first one leaves, not with what it found
    const second = core.updateConfiguration({ services: { Door: { release: "1" } } });
    while (!gates.length) await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(door.getParameters().release, "2");
    gates[0]();
    await first;
    await second;
    assert.strictEqual(door.getParameters().release, "1");
    assert.strictEqual(core.configuration.Door.release, "1");
    assert.deepStrictEqual(events, ["open 1", "close 1", "open 2", "close 2", "open 1"]);
  }

  @test
  async whatIsDerivedFollowsWhatItDerivesFrom() {
    const door = await this.add({ region: "eu" });
    const labels: (string | undefined)[] = [];
    const shouts: (string | undefined)[] = [];
    door.getParameters().with(params => {
      labels.push(params.label);
    });
    door.getParameters().with(params => {
      shouts.push(params.shout);
    });
    await changeParameters({ Door: { region: "us" } });
    assert.deepStrictEqual(labels, ["door of eu", "door of us"]);
    assert.deepStrictEqual(shouts, ["EU", "US"]);
    await changeParameters({ Door: { region: "us", label: "mine" } });
    assert.deepStrictEqual(labels, ["door of eu", "door of us", "mine"]);
    assert.deepStrictEqual(shouts, ["EU", "US"]);
  }

  @test
  async aCallbackThatStartsToWaitIsAwaited() {
    const door = await this.add({ region: "eu" });
    const seen: (boolean | undefined)[] = [];
    door.getParameters().with(params => {
      seen.push(params.started);
      return params.started ? Promise.reject(new Error("cannot open")) : undefined;
    });
    await changeParameters({ Door: { region: "eu", started: true } });
    // Refused once the change was accepted: the door has its former parameters and ran with them
    assert.strictEqual(door.getParameters().started, undefined);
    assert.strictEqual((useCore() as any).configuration.Door.started, undefined);
    assert.deepStrictEqual(seen, [undefined, true, undefined]);
  }

  @test
  async aRefusedChangeOfTheApplicationParametersIsNotKept() {
    const core: any = useCore();
    const door = await this.add({});
    const former = core.getParameters().region;
    const logs = this.stub(core, "log");
    const updates: any = { parameters: { region: "none" }, services: { Unknown: { any: 1 } } };
    await core.updateConfiguration(updates);
    logs.restore();
    assert.notStrictEqual(door.getParameters().region, "none");
    // No service runs with it: the application does not either
    assert.strictEqual(core.getParameters().region, former);
    // What the caller gave is left as it was
    assert.deepStrictEqual(updates, { parameters: { region: "none" }, services: { Unknown: { any: 1 } } });
    // A change that a service accepts is kept
    await core.updateConfiguration({ parameters: { region: "eu" } });
    assert.strictEqual(door.getParameters().region, "eu");
    assert.strictEqual(core.getParameters().region, "eu");
    await core.updateConfiguration({ parameters: { region: former } });
  }

  @test
  async anApplicationThatStopsIgnoresAChange() {
    const door = await this.add({ notify: true });
    const status = State.getStateStatus(useCore());
    const state = status.state;
    try {
      for (const stopped of ["stopping", "stopped"]) {
        status.state = stopped;
        await changeParameters({ Door: { notify: false } });
        assert.deepStrictEqual(await useCore().updateConfiguration({ services: { Door: { notify: false } } }), {
          refused: []
        });
        assert.strictEqual(door.getParameters().notify, true);
        assert.deepStrictEqual(door.seen, [true]);
        assert.strictEqual(door.released, 0);
      }
    } finally {
      status.state = state;
    }
    await changeParameters({ Door: { notify: false } });
    assert.deepStrictEqual(door.seen, [true, false]);
  }
}
