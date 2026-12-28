import { describe, it } from "vitest";
import * as assert from "assert";
import { InvitationService } from "./invitationservice.service.js";

/**
 * @param userModel - the user repository
 * @returns the service and a POST context inviting a known ident then an unknown one, without the full application
 */
function setup(userModel: any) {
  const service: any = Object.create(InvitationService.prototype);
  const target = {
    uuid: "m1",
    getUUID: () => "m1",
    canAct: async () => true,
    __invitations: {},
    __pendings: {}
  };
  service.model = { ref: () => ({ get: async () => target }) };
  service.parameters = {
    attribute: "__invitations",
    pendingAttribute: "__pendings",
    mapAttribute: "invitations",
    mapFields: []
  };
  service.name = "invitations";
  service.authenticationService = {
    getIdentModel: () => ({ get: async (id: string) => (id === "known_email" ? { getUser: () => "u2" } : undefined) }),
    getUserModel: () => userModel
  };
  service.created = [];
  service.invitationStore = {
    // The store answers after the invitation of the known ident has failed
    exists: () => new Promise(resolve => setTimeout(() => resolve(false), 20)),
    create: async (uuid: string) => service.created.push(uuid)
  };
  service.patched = 0;
  service.updateModel = async () => service.patched++;
  service.emit = () => {};
  const inviter = { getUUID: () => "u1", toPublicEntry: () => ({ uuid: "u1" }) };
  const ctx: any = {
    getParameters: () => ({ uuid: "m1" }),
    getHttpContext: () => ({ getMethod: () => "POST" }),
    getCurrentUser: async () => inviter,
    getCurrentUserId: () => "u1",
    getRequestBody: async () => ({ idents: ["known_email", "new_email"], metadata: { role: "reader" } })
  };
  return { service, ctx };
}

describe("InvitationService failures", () => {
  it("fails the request, and nothing else, when an invitation cannot be recorded", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { service, ctx } = setup({
        get: async () => {
          throw new Error("Not found: u2");
        }
      });
      await assert.rejects(() => service.invite(ctx), /Not found: u2/);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.strictEqual(service.patched, 0);
      assert.deepStrictEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("records the invitations of a known and of an unknown ident", async () => {
    const added: string[] = [];
    const user = { getUUID: () => "u2", invitations: [] };
    const { service, ctx } = setup({
      get: async () => user,
      ref: () => ({ upsertItemToCollection: async (attribute: string) => added.push(attribute) })
    });
    await service.invite(ctx);
    assert.deepStrictEqual(added, ["invitations"]);
    assert.deepStrictEqual(service.created, ["new_email_invitations"]);
    assert.strictEqual(service.patched, 1);
    // An ident already invited gets the invitation added to its entry
    const attributes: string[] = [];
    service.invitationStore = {
      exists: async () => true,
      setAttribute: async (_uuid: string, attribute: string) => attributes.push(attribute)
    };
    await service.invite(ctx);
    assert.deepStrictEqual(attributes, ["invit_m1"]);
  });
});
