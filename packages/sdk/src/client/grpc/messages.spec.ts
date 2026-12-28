import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as protoLoader from "@grpc/proto-loader";
import { describe, expect, it } from "vitest";
import { MessageConverter } from "./messages.js";

const file = join(mkdtempSync(join(tmpdir(), "webda-sdk-messages-")), "app.proto");
writeFileSync(
  file,
  `syntax = "proto3";
package webda;
import "google/protobuf/field_mask.proto";
import "google/protobuf/struct.proto";
message Item { optional string text = 1; repeated string tags = 2; google.protobuf.Struct data = 3; Item child = 4;
  repeated Item items = 5; bytes raw = 6; optional string due = 7; repeated google.protobuf.Struct maps = 8; }
message ItemInput { Item item = 1; repeated string tags = 2; google.protobuf.Struct data = 3;
  optional google.protobuf.FieldMask update_mask_2 = 536870911; }
service ItemService { rpc Patch(ItemInput) returns (Item); rpc Send(Item) returns (Item); }`
);
const definition = protoLoader.loadSync(file, { keepCase: true, longs: String, defaults: false });
const service = definition["webda.ItemService"] as protoLoader.ServiceDefinition;
const converter = new MessageConverter(definition, "webda");

/**
 * @param rpc - the method
 * @param input - the input
 * @returns the message on the wire
 */
const sent = (rpc: string, input: any): any =>
  service[rpc].requestDeserialize(converter.convert(service[rpc]).requestSerialize(input));

describe("MessageConverter", () => {
  it("names the empty lists and maps in the mask of the request", () => {
    const item = { tags: [], data: {}, child: { tags: [], items: [{ tags: [] }] }, items: [] };
    expect(sent("Patch", { tags: [], data: {}, item }).update_mask_2.paths).toEqual([
      "item.tags",
      "item.data",
      "item.child.tags",
      "item.items",
      "tags",
      "data"
    ]);
    expect(sent("Patch", { tags: ["a"], data: { a: [] }, item: { text: "" } })).not.toHaveProperty("update_mask_2");
    // A request without a mask
    expect(sent("Send", { tags: [], text: "a" })).toEqual({ text: "a" });
  });

  it("sends the JSON form of the values, and reads it back", () => {
    const due = new Date(0);
    const link = { toJSON: () => ({ text: "link" }) };
    const data = { text: "", zero: 0, off: false, none: null, list: [1, []], map: { due }, missing: undefined };
    const { convert } = MessageConverter.prototype;
    const method = convert.call(converter, service.Send);
    const input = { text: "a", due, raw: Buffer.from([1, 2]), data, child: link, items: [link], maps: [{ a: 1 }, {}] };
    expect(method.responseDeserialize(method.requestSerialize(input))).toEqual({
      text: "a",
      due: "1970-01-01T00:00:00.000Z",
      raw: Buffer.from([1, 2]),
      data: { text: "", zero: 0, off: false, none: null, list: [1, []], map: { due: "1970-01-01T00:00:00.000Z" } },
      child: { text: "link" },
      items: [{ text: "link" }],
      maps: [{ a: 1 }, {}]
    });
    // A list and a map without content on the wire
    const wire = service.Send.requestSerialize({ data: { fields: { list: { listValue: {} }, none: {} } }, maps: [{}] });
    expect(method.responseDeserialize(wire)).toEqual({ data: { list: [], none: null }, maps: [{}] });
  });
});
