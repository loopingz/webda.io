import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as protoLoader from "@grpc/proto-loader";
import { applyUpdateMask, fromMessage, toMessage, type MessageType } from "./grpc-messages.js";

/** Messages a proto file written by hand may have */
@suite
class GrpcMessagesTest {
  definitions: protoLoader.PackageDefinition;

  /** Load the messages */
  beforeAll() {
    const file = join(mkdtempSync(join(tmpdir(), "grpc-messages-")), "written.proto");
    writeFileSync(
      file,
      `syntax = "proto3";
package webda;
import "google/protobuf/struct.proto";
message Entry {
  optional int64 count = 1;
  optional int64 code = 2;
  optional int64 either = 3;
  map<string, Entry> children = 4;
  repeated Entry list = 5;
  google.protobuf.Struct data = 6;
  oneof kind { string text = 7; bool flag = 8; }
  string name = 9;
  string _name = 10;
}
service EntryService { rpc Send(Entry) returns (Entry); }`
    );
    this.definitions = protoLoader.loadSync(file, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: false,
      oneofs: false
    });
  }

  /** @returns the type of the messages, and how to find the others */
  get type(): [MessageType, (name: string) => MessageType] {
    const resolve = (name: string) => this.definitions[`webda.${name}`]?.type as unknown as MessageType;
    return [resolve("Entry"), resolve];
  }

  /**
   * Send a message
   * @param message - what a client sends
   * @param schema - the schema of the operation
   * @returns what the operation receives
   */
  receive(message: any, schema?: any): any {
    const { requestSerialize, requestDeserialize } = (this.definitions["webda.EntryService"] as any).Send;
    return fromMessage(requestDeserialize(requestSerialize(message)), ...this.type, schema);
  }

  @test
  longNumbers() {
    const schema = {
      properties: {
        count: { type: "integer" },
        code: { type: "string" },
        either: { anyOf: [{ type: "null" }, { type: "number" }] },
        list: { type: "array", items: { $ref: "#/definitions/Entry%3C%7B%7D%3E" } }
      },
      definitions: { "Entry<{}>": { properties: { count: { type: "integer" } } } }
    };
    assert.deepStrictEqual(this.receive({ count: 1, code: 2, either: 3, list: [{ count: 0, code: 5 }] }, schema), {
      count: 1,
      code: "2",
      either: 3,
      list: [{ count: 0, code: "5" }]
    });
    assert.deepStrictEqual(this.receive({ count: "-9007199254740991" }, schema), { count: -9007199254740991 });
    assert.throws(() => this.receive({ count: "9007199254740993" }, schema), /count: 9007199254740993 is too large/);
    // Without a schema they stay exact
    assert.deepStrictEqual(this.receive({ count: "9007199254740993" }), { count: "9007199254740993" });
  }

  @test
  onlyWhatIsSentIsReceived() {
    assert.deepStrictEqual(this.receive({}), {});
    assert.deepStrictEqual(this.receive({ flag: false }), { flag: false });
    // An attribute named like the marker of an optional field is an attribute
    assert.deepStrictEqual(this.receive({ _name: "name", name: "" }), { _name: "name", name: "" });
    assert.deepStrictEqual(this.receive({ children: { a: { text: "" } } }), { children: { a: { text: "" } } });
    assert.deepStrictEqual(this.receive({}, { required: ["list", "text"], properties: {} }), { list: [] });
  }

  @test
  objectsWithoutDeclaredProperties() {
    assert.deepStrictEqual(this.receive({ data: {} }), { data: {} });
    assert.deepStrictEqual(this.receive({ data: { fields: { a: { listValue: {} }, b: {} } } }), {
      data: { a: [], b: null }
    });
    const data = { text: "", zero: 0, off: false, none: null, list: [1, { a: "b" }], map: {} };
    const message = toMessage({ data: { ...data, missing: undefined }, list: [{ data }] }, ...this.type);
    assert.deepStrictEqual(this.receive(message), { data, list: [{ data }] });
  }

  @test
  updateMask() {
    const mask = {
      name: "mask",
      number: 536870911,
      label: "",
      type: "TYPE_MESSAGE",
      typeName: "google.protobuf.FieldMask"
    };
    const [type, resolve] = this.type;
    const masked = { ...type, field: [...type.field, mask] };
    const input: any = { mask: { paths: ["children", "list", "data"] }, data: {}, text: "" };
    applyUpdateMask(input, masked, resolve, true);
    assert.deepStrictEqual(input, { children: {}, list: [], data: {}, text: "" });
    // Without mask: an empty map is kept when the operation is not an update, or in a file without the field
    applyUpdateMask(input, type, resolve, false);
    assert.deepStrictEqual(input.data, {});
    applyUpdateMask(input, type, resolve, true);
    assert.deepStrictEqual(input, { children: {}, list: [], text: "" });
  }

  @test
  aValueThatDoesNotFitIsNotConverted() {
    const output = { data: "text", list: null, text: undefined, children: { a: {} }, count: 1 };
    assert.deepStrictEqual(toMessage(output, ...this.type), output);
    // The type of a field is not found
    assert.deepStrictEqual(
      toMessage({ list: [{ data: {} }] }, this.type[0], () => undefined),
      {
        list: [{ data: {} }]
      }
    );
  }
}
