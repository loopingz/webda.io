import { describe, it, vi } from "vitest";
import * as assert from "assert";
import { EventEmitter } from "events";
import { ClusterService, ClusterServiceParameters } from "./cluster.service.js";

const core = vi.hoisted(() => ({ services: {} as any }));
vi.mock("@webda/core", async original => ({
  ...(await original<any>()),
  useApplication: () => ({ getModels: () => ({}) }),
  useCore: () => ({ getServices: () => core.services }),
  useCoreEvents: () => {}
}));

/**
 * Service with events
 * @param events - what it shares
 * @returns the service
 */
const emitter = (events: any) => Object.assign(new EventEmitter(), events);

describe("ClusterService events", () => {
  it("shares the events for the instances, once, next to the ones for the clients", async () => {
    core.services = {
      IAM: emitter({ getClientEvents: () => ["Public"], getClusterEvents: () => ["Changed", "Public"] }),
      Legacy: emitter({ getClientEvents: () => ["Public"] })
    };
    const service: any = Object.create(ClusterService.prototype);
    service.initMetrics = () => {};
    service.parameters = new ClusterServiceParameters().load({});
    const sent: any[] = [];
    service.sendMessage = async (message: any) => sent.push(`${message.emitter}.${message.event}`);
    await service.init();
    core.services.IAM.emit("Changed", {});
    core.services.IAM.emit("Public", {});
    core.services.IAM.emit("Private", {});
    core.services.Legacy.emit("Public", {});
    assert.deepStrictEqual(sent, ["IAM.Changed", "IAM.Public", "Legacy.Public"]);
  });
});
