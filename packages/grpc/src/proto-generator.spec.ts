import { suite, test } from "@webda/test";
import * as assert from "assert";
import { generateProto } from "./proto-generator.js";
import type { JSONSchema7 } from "json-schema";

@suite
class ProtoGeneratorTest {
  @test
  emptyOperations() {
    const result = generateProto({}, {});
    assert.ok(result.includes('syntax = "proto3"'));
    assert.ok(result.includes("package webda;"));
    assert.ok(result.includes('import "google/protobuf/empty.proto"'));
    assert.ok(result.includes('import "google/protobuf/struct.proto"'));
    // No services or messages
    assert.ok(!result.includes("service "));
    assert.ok(!result.includes("message "));
  }

  @test
  customPackageName() {
    const result = generateProto({}, {}, "myapp");
    assert.ok(result.includes("package myapp;"));
  }

  @test
  defaultPackageName() {
    const result = generateProto({}, {});
    assert.ok(result.includes("package webda;"));
  }

  @test
  unionsWithOneScalarType() {
    const result = generateProto(
      { "Task.Create": { input: "MyApp/Task" } },
      {
        "MyApp/Task": {
          type: "object",
          properties: {
            // Input schema of a ModelLink: a key, anything, or an object
            owner: { anyOf: [{ type: "string" }, {}, { allOf: [{}, { type: "object" }] }] },
            count: { oneOf: [{ type: "integer" }, { type: "null" }] },
            mixed: { anyOf: [{ type: "string" }, { type: "number" }] },
            objects: { anyOf: [{ $ref: "#/definitions/A" }, { $ref: "#/definitions/B" }] },
            owners: { type: "array", items: { anyOf: [{ type: "string" }, { type: "object" }] } }
          }
        }
      }
    );
    assert.ok(result.includes("optional string owner = 1;"), result);
    assert.ok(result.includes("optional int32 count = 2;"), result);
    // No single scalar type: still a Struct
    assert.ok(result.includes("optional google.protobuf.Struct mixed = 3;"), result);
    assert.ok(result.includes("optional google.protobuf.Struct objects = 4;"), result);
    assert.ok(result.includes("repeated string owners = 5;"), result);
  }

  @test
  inputAndOutputMessagesOfAModel() {
    const output: JSONSchema7 = {
      type: "object",
      properties: { _user: { type: "string" }, createdAt: { type: "string" }, title: { type: "string" } },
      required: ["title", "createdAt"]
    };
    const input: JSONSchema7 = {
      type: "object",
      properties: { _user: { anyOf: [{ type: "string" }, {}] }, title: { type: "string" } },
      required: ["title"]
    };
    const result = generateProto(
      {
        "Task.Create": { input: "MyApp/Task?", output: "MyApp/Task" },
        "Task.Get": { input: "uuidRequest", output: "MyApp/Task" },
        "Task.Query": { input: "searchRequest", output: "MyApp/TaskQueryResult" }
      },
      {
        "MyApp/Task": output,
        uuidRequest: { type: "object", properties: { uuid: { type: "string" } }, required: ["uuid"] },
        searchRequest: { type: "object", properties: { query: { type: "string" } } },
        "MyApp/TaskQueryResult": {
          type: "object",
          properties: { results: { type: "array", items: { $ref: "#/definitions/MyApp/Task" } } }
        }
      },
      "webda",
      { "MyApp/Task": input }
    );
    // What the operations return: every output field, the link as its key
    assert.match(
      result,
      /message Task \{\n {2}optional string _user = 1;\n {2}optional string createdAt = 2;\n {2}optional string title = 3;\n\}/
    );
    // What they accept
    assert.match(result, /message TaskInput \{\n {2}optional string _user = 1;\n {2}optional string title = 2;\n\}/);
    assert.ok(result.includes("rpc Create(TaskInput) returns (Task);"), result);
    assert.ok(result.includes("rpc Get(UuidRequest) returns (Task);"), result);
    assert.ok(result.includes("repeated Task results = 1;"), result);
    // Without input schemas the model message serves both ways, as before
    const single = generateProto(
      { "Task.Create": { input: "MyApp/Task?", output: "MyApp/Task" } },
      { "MyApp/Task": output }
    );
    assert.ok(single.includes("rpc Create(Task) returns (Task);"), single);
    assert.ok(!single.includes("TaskInput"), single);
  }

  @test
  crudOperationsWithInputOutput() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/Post": {
        type: "object",
        properties: {
          title: { type: "string" },
          body: { type: "string" }
        }
      },
      "MyApp/PostResponse": {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" }
        }
      }
    };

    const operations = {
      "Post.Create": {
        input: "MyApp/Post",
        output: "MyApp/PostResponse"
      },
      "Post.Get": {
        output: "MyApp/PostResponse"
      }
    };

    const result = generateProto(operations, schemas);

    // Should create PostService
    assert.ok(result.includes("service PostService {"), "Should group into PostService");
    // Should create Post and PostResponse messages
    assert.ok(result.includes("message Post {"), "Should create Post message");
    assert.ok(result.includes("message PostResponse {"), "Should create PostResponse message");
    // Should create rpcs
    assert.ok(result.includes("rpc Create(Post) returns (PostResponse);"), "Should create Create rpc");
    assert.ok(
      result.includes("rpc Get(google.protobuf.Empty) returns (PostResponse);"),
      "Should create Get rpc with Empty input"
    );
  }

  @test
  hiddenOperationsAreSkipped() {
    const operations = {
      "Post.Create": {
        input: "MyApp/Post",
        hidden: true
      },
      "Post.Get": {
        output: "MyApp/PostResponse"
      }
    };
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/PostResponse": {
        type: "object",
        properties: {
          id: { type: "string" }
        }
      }
    };

    const result = generateProto(operations, schemas);

    // Hidden operations should not appear
    assert.ok(!result.includes("rpc Create"), "Hidden operation Create should not appear");
    // But visible ones should
    assert.ok(result.includes("rpc Get"), "Visible operation Get should appear");
  }

  @test
  serviceGroupingByPrefix() {
    const operations = {
      "Post.Create": {},
      "Post.Get": {},
      "User.Login": {},
      "User.Logout": {}
    };

    const result = generateProto(operations, {});

    assert.ok(result.includes("service PostService {"), "Should create PostService");
    assert.ok(result.includes("service UserService {"), "Should create UserService");
    assert.ok(result.includes("rpc Create(google.protobuf.Empty)"), "Should create Create rpc in PostService");
    assert.ok(result.includes("rpc Get(google.protobuf.Empty)"), "Should create Get rpc in PostService");
    assert.ok(result.includes("rpc Login(google.protobuf.Empty)"), "Should create Login rpc in UserService");
    assert.ok(result.includes("rpc Logout(google.protobuf.Empty)"), "Should create Logout rpc in UserService");
  }

  @test
  operationWithoutDotGoesToDefaultService() {
    const operations = {
      Health: {}
    };

    const result = generateProto(operations, {});
    assert.ok(
      result.includes("service DefaultService {"),
      "Should create DefaultService for operations without a dot prefix"
    );
    assert.ok(result.includes("rpc Health(google.protobuf.Empty)"), "Should use opId as rpcName");
  }

  @test
  emptyInputOutputUsesGoogleProtobufEmpty() {
    const operations = {
      "Post.List": {}
    };

    const result = generateProto(operations, {});
    assert.ok(
      result.includes("rpc List(google.protobuf.Empty) returns (google.protobuf.Empty);"),
      "Should use google.protobuf.Empty for both input and output when none defined"
    );
  }

  @test
  streamingHints() {
    const operations = {
      "Stream.ServerPush": {
        grpc: { streaming: "server" }
      },
      "Stream.ClientPush": {
        grpc: { streaming: "client" }
      },
      "Stream.Bidi": {
        grpc: { streaming: "bidi" }
      },
      "Stream.Unary": {}
    };

    const result = generateProto(operations, {});

    assert.ok(
      result.includes("rpc ServerPush(google.protobuf.Empty) returns (stream google.protobuf.Empty);"),
      "Server streaming should have 'stream' on output"
    );
    assert.ok(
      result.includes("rpc ClientPush(stream google.protobuf.Empty) returns (google.protobuf.Empty);"),
      "Client streaming should have 'stream' on input"
    );
    assert.ok(
      result.includes("rpc Bidi(stream google.protobuf.Empty) returns (stream google.protobuf.Empty);"),
      "Bidi streaming should have 'stream' on both"
    );
    assert.ok(
      result.includes("rpc Unary(google.protobuf.Empty) returns (google.protobuf.Empty);"),
      "Unary should have no 'stream' keyword"
    );
  }

  @test
  messageGenerationFromJsonSchema() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/Item": {
        type: "object",
        properties: {
          name: { type: "string" },
          count: { type: "number" },
          price: { type: "number", format: "float" },
          quantity: { type: "number", format: "int32" },
          bigNum: { type: "number", format: "int64" },
          active: { type: "boolean" },
          rank: { type: "integer" },
          bigRank: { type: "integer", format: "int64" }
        }
      }
    };

    const operations = {
      "Item.Get": {
        output: "MyApp/Item"
      }
    };

    const result = generateProto(operations, schemas);

    assert.ok(result.includes("message Item {"), "Should create Item message");
    assert.ok(result.includes("string name = 1;"), "String field");
    assert.ok(result.includes("double count = 2;"), "Number field defaults to double");
    assert.ok(result.includes("float price = 3;"), "Float format");
    assert.ok(result.includes("int32 quantity = 4;"), "Int32 format for number");
    assert.ok(result.includes("int64 bigNum = 5;"), "Int64 format for number");
    assert.ok(result.includes("bool active = 6;"), "Boolean field");
    assert.ok(result.includes("int32 rank = 7;"), "Integer type defaults to int32");
    assert.ok(result.includes("int64 bigRank = 8;"), "Integer with int64 format");
  }

  @test
  stringFormats() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/Dates": {
        type: "object",
        properties: {
          created: { type: "string", format: "date-time" },
          birthday: { type: "string", format: "date" },
          bigId: { type: "string", format: "int64" },
          plain: { type: "string" }
        }
      }
    };

    const operations = {
      "Date.Get": { output: "MyApp/Dates" }
    };

    const result = generateProto(operations, schemas);

    assert.ok(result.includes("string created = 1;"), "date-time maps to string");
    assert.ok(result.includes("string birthday = 2;"), "date maps to string");
    assert.ok(result.includes("int64 bigId = 3;"), "string with int64 format maps to int64");
    assert.ok(result.includes("string plain = 4;"), "plain string");
  }

  @test
  nestedObjectMessage() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/Container": {
        type: "object",
        properties: {
          label: { type: "string" },
          metadata: {
            type: "object",
            properties: {
              key: { type: "string" },
              value: { type: "string" }
            }
          }
        }
      }
    };

    const operations = {
      "Container.Get": { output: "MyApp/Container" }
    };

    const result = generateProto(operations, schemas);

    assert.ok(result.includes("message Container {"), "Should create Container message");
    assert.ok(result.includes("message ContainerMetadata {"), "Should create nested ContainerMetadata message");
    assert.ok(result.includes("ContainerMetadata metadata = 2;"), "Should reference nested message type");
    assert.ok(result.includes("string key = 1;"), "Nested message should have fields");
    assert.ok(result.includes("string value = 2;"), "Nested message should have fields");
  }

  @test
  objectWithoutPropertiesUsesStruct() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/Dynamic": {
        type: "object",
        properties: {
          data: { type: "object" } // no properties => Struct
        }
      }
    };

    const operations = {
      "Dynamic.Get": { output: "MyApp/Dynamic" }
    };

    const result = generateProto(operations, schemas);

    assert.ok(result.includes("google.protobuf.Struct data = 1;"), "Object without properties maps to Struct");
  }

  @test
  arrayField() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/List": {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: { type: "string" }
          },
          numbers: {
            type: "array",
            items: { type: "integer" }
          }
        }
      }
    };

    const operations = {
      "List.Get": { output: "MyApp/List" }
    };

    const result = generateProto(operations, schemas);

    assert.ok(result.includes("repeated string items = 1;"), "Array of strings should be repeated string");
    assert.ok(result.includes("repeated int32 numbers = 2;"), "Array of integers should be repeated int32");
  }

  @test
  refField() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/Order": {
        type: "object",
        properties: {
          item: { $ref: "#/definitions/MyApp/Item" }
        }
      },
      "MyApp/Item": {
        type: "object",
        properties: {
          name: { type: "string" }
        }
      }
    };

    const operations = {
      "Order.Get": { output: "MyApp/Order" }
    };

    const result = generateProto(operations, schemas);

    assert.ok(result.includes("Item item = 1;"), "Ref should resolve to message name");
  }

  @test
  componentsSchemaRef() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/Widget": {
        type: "object",
        properties: {
          part: { $ref: "#/components/schemas/MyApp/Part" }
        }
      }
    };

    const operations = {
      "Widget.Get": { output: "MyApp/Widget" }
    };

    const result = generateProto(operations, schemas);

    assert.ok(result.includes("Part part = 1;"), "Components schema ref should resolve");
  }

  @test
  operationWithSummary() {
    const operations = {
      "Post.Create": {
        summary: "Create a new post"
      }
    };

    const result = generateProto(operations, {});

    assert.ok(result.includes("// Create a new post"), "Summary should appear as comment before rpc");
  }

  @test
  operationWithInputSchema() {
    const schemas: Record<string, JSONSchema7> = {
      uuidRequest: {
        type: "object",
        properties: {
          uuid: { type: "string" }
        }
      }
    };

    const operations = {
      "Post.Get": {
        input: "uuidRequest",
        output: "MyApp/PostResponse"
      }
    };

    const schemasWithOutput: Record<string, JSONSchema7> = {
      ...schemas,
      "MyApp/PostResponse": {
        type: "object",
        properties: {
          id: { type: "string" }
        }
      }
    };

    const result = generateProto(operations, schemasWithOutput);

    // Input schema should become the input type
    assert.ok(result.includes("message UuidRequest {"), "Should create message from input schema");
    assert.ok(result.includes("rpc Get(UuidRequest) returns (PostResponse);"), "Should use input as input type");
  }

  @test
  inputUsedAsRpcInputType() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/CreateInput": {
        type: "object",
        properties: { title: { type: "string" } }
      }
    };

    const operations = {
      "Post.Create": {
        input: "MyApp/CreateInput"
      }
    };

    const result = generateProto(operations, schemas);

    // input should be used as the RPC input type
    assert.ok(result.includes("rpc Create(CreateInput)"), "Input should be used as RPC input type");
  }

  @test
  schemaToMessageNameHandlesSlashAndDotNotation() {
    const schemas: Record<string, JSONSchema7> = {
      "WebdaSample/Post": {
        type: "object",
        properties: { title: { type: "string" } }
      },
      "my.nested.schema": {
        type: "object",
        properties: { value: { type: "string" } }
      }
    };

    const operations = {
      "Post.Get": { output: "WebdaSample/Post" },
      "Nested.Get": { output: "my.nested.schema" }
    };

    const result = generateProto(operations, schemas);

    // "WebdaSample/Post" → "Post"
    assert.ok(result.includes("message Post {"), "Slash-separated should use last segment");
    // "my.nested.schema" → "MyNestedSchema"
    assert.ok(result.includes("message MyNestedSchema {"), "Dot-separated should be PascalCased and joined");
  }

  @test
  unknownTypeDefaultsToStruct() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/Mystery": {
        type: "object",
        properties: {
          unknownField: {} // no type at all
        }
      }
    };

    const operations = {
      "Mystery.Get": { output: "MyApp/Mystery" }
    };

    const result = generateProto(operations, schemas);

    assert.ok(result.includes("google.protobuf.Struct unknownField = 1;"), "Unknown type should default to Struct");
  }

  @test
  arrayWithoutItemsDefaultsToStruct() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/Flexible": {
        type: "object",
        properties: {
          tags: {
            type: "array"
            // no items defined
          }
        }
      }
    };

    const operations = {
      "Flexible.Get": { output: "MyApp/Flexible" }
    };

    const result = generateProto(operations, schemas);

    // Array without items should use Struct as the element type
    assert.ok(result.includes("repeated google.protobuf.Struct tags = 1;"), "Array without items should repeat Struct");
  }

  @test
  numberIntegerFormat() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/NumTypes": {
        type: "object",
        properties: {
          intField: { type: "number", format: "integer" }
        }
      }
    };

    const operations = {
      "NumTypes.Get": { output: "MyApp/NumTypes" }
    };

    const result = generateProto(operations, schemas);

    assert.ok(result.includes("int32 intField = 1;"), "Number with 'integer' format maps to int32");
  }

  @test
  arrayTypeInJsonTypeToProtoRecursion() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/Nested": {
        type: "object",
        properties: {
          matrix: {
            type: "array",
            items: {
              type: "array",
              items: { type: "integer" }
            }
          }
        }
      }
    };

    const operations = {
      "Nested.Get": { output: "MyApp/Nested" }
    };

    // This exercises the "array" case within jsonTypeToProto
    const result = generateProto(operations, schemas);
    // The outer array items is an array of integers
    // jsonTypeToProto for "array" type recurses into items
    assert.ok(result.includes("repeated int32 matrix = 1;"), "Nested array should recurse into items");
  }

  @test
  operationWithInputSchemaNotInSchemas() {
    const operations = {
      "Post.Create": {
        input: "MyApp/NonExistent"
      }
    };

    const result = generateProto(operations, {});

    // If schema not found, should use Empty
    assert.ok(result.includes("rpc Create(google.protobuf.Empty)"), "Missing schema should fall back to Empty");
  }

  @test
  operationWithOutputSchemaNotInSchemas() {
    const operations = {
      "Post.Get": {
        output: "MyApp/NonExistent"
      }
    };

    const result = generateProto(operations, {});

    assert.ok(result.includes("returns (google.protobuf.Empty)"), "Missing output schema should fall back to Empty");
  }

  /**
   * `schemaToMessageName` strips generic-arg brackets (`<...>`) so a
   * type like `BinaryFileInfo<{}>` lands as the bare `BinaryFileInfo`
   * proto identifier. Without this strip step the URL-encoded form
   * (`BinaryFileInfo%3C%7B%7D%3E`) leaked into the proto output and
   * proto-loader rejected it as an illegal token.
   */
  @test
  refWithGenericBracketsStripsThemFromMessageName() {
    const schemas: Record<string, JSONSchema7> = {
      Wrap: {
        type: "object",
        properties: {
          payload: { $ref: "#/definitions/BinaryFileInfo%3C%7B%7D%3E" }
        }
      },
      "BinaryFileInfo<{}>": {
        type: "object",
        properties: { hash: { type: "string" } }
      }
    };
    const operations = { "Wrap.Get": { output: "Wrap" } };

    const result = generateProto(operations, schemas);
    assert.ok(result.includes("BinaryFileInfo payload = 1;"), "field type drops the bracket noise");
    assert.ok(result.includes("message BinaryFileInfo {"), "message body is emitted under the cleaned name");
  }

  /**
   * A `#/definitions/<name>` ref whose target schema is missing falls
   * back to `google.protobuf.Struct` so proto-loader gets a valid
   * identifier instead of a dangling reference. Component-schema refs
   * keep their original behaviour and emit the bare name (verified in
   * `componentsSchemaRef` above).
   */
  @test
  unresolvedDefinitionsRefFallsBackToStruct() {
    const schemas: Record<string, JSONSchema7> = {
      Outer: {
        type: "object",
        properties: {
          inner: { $ref: "#/definitions/__never__" }
        }
      }
    };
    const operations = { "Outer.Get": { output: "Outer" } };

    const result = generateProto(operations, schemas);
    assert.ok(
      result.includes("google.protobuf.Struct inner = 1;"),
      "unresolved #/definitions ref must fall back to Struct"
    );
  }

  /**
   * Operation schemas that carry their own `definitions` block (e.g.
   * an output schema generated by the compiler with hoisted
   * definitions) get those folded into the flat schema registry
   * before the proto walker resolves refs. Without this the
   * `BinaryMap<T>` ref inside a method's output schema would fall
   * back to `google.protobuf.Struct` even though the definition is
   * sitting next to it in the same schema.
   */
  @test
  operationSchemaLocalDefinitionsAreFoldedIntoRegistry() {
    const schemas: Record<string, JSONSchema7> = {
      "Wrap.Output": {
        type: "object",
        properties: {
          map: { $ref: "#/definitions/BinaryMap" }
        },
        definitions: {
          BinaryMap: {
            type: "object",
            properties: { hash: { type: "string" } }
          }
        }
      }
    };
    const operations = { "Wrap.Get": { output: "Wrap.Output" } };

    const result = generateProto(operations, schemas);
    assert.ok(
      result.includes("BinaryMap map = 1;"),
      "ref to a local definition resolves to a real message instead of Struct"
    );
    assert.ok(result.includes("message BinaryMap {"), "the local definition is emitted as a top-level message");
  }

  /**
   * A sanitized message name that would otherwise begin with a digit
   * (e.g. `&1$metadata` after the strip becomes `1Metadata`) gets a
   * leading underscore so it satisfies proto3's
   * `[A-Za-z_][A-Za-z0-9_]*` identifier rule.
   */
  @test
  sanitizedMessageNameNeverStartsWithDigit() {
    const schemas: Record<string, JSONSchema7> = {
      Container: {
        type: "object",
        properties: {
          value: { $ref: "#/definitions/&1$metadata" }
        }
      },
      "&1$metadata": {
        type: "object",
        properties: { width: { type: "number" } }
      }
    };
    const operations = { "Container.Get": { output: "Container" } };

    const result = generateProto(operations, schemas);
    // The cleaned name is `1Metadata`; we expect `_1Metadata` after the
    // leading-letter guard.
    assert.ok(result.includes("_1Metadata value = 1;"), "leading-digit sanitized name is prefixed with `_`");
  }

  @test
  async streamsFromTheOperationStreamingMode() {
    const schemas = {
      "Relay.Frame": { type: "object", properties: { frame: { type: "string" } }, "x-webda-stream": true }
    } as any;
    const proto = generateProto(
      {
        "Relay.Connect": { id: "Relay.Connect", input: "Relay.Frame", output: "Relay.Frame", streaming: "bidi" },
        "Relay.Watch": { id: "Relay.Watch", input: "void", output: "Relay.Frame", streaming: "server" }
      } as any,
      schemas,
      "webda"
    );
    assert.match(proto, /rpc Connect\(stream \w+\) returns \(stream \w+\);/);
    assert.match(proto, /rpc Watch\(google\.protobuf\.Empty\) returns \(stream \w+\);/);

    // Invalid URI escape sequences in schemaRef and $ref fall back to raw strings
    const badUriProto = generateProto(
      { "Bad.Op": { id: "Bad.Op", input: "Bad%E0%A4%A", output: "void" } } as any,
      {
        "Bad%E0%A4%A": {
          type: "object",
          properties: {
            nested: { $ref: "#/definitions/Nested%E0%A4%A" }
          }
        }
      } as any,
      "webda"
    );
    assert.ok(badUriProto.includes("message BadE0A4A"));
  }

  @test
  optionalSchemaVariantsResolveToTheBaseSchema() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/Post": {
        type: "object",
        properties: { title: { type: "string" }, author: { $ref: "#/definitions/Author" } },
        definitions: {
          Author: { type: "object", properties: { fromDefinitions: { type: "string" } } }
        }
      },
      // Already in the registry: the local definition of the same name must not replace it
      Author: { type: "object", properties: { fromRegistry: { type: "string" } } }
    };
    const result = generateProto(
      {
        // `?` is the "ignore required" variant of the same schema
        "Post.Patch": { input: "MyApp/Post?", output: "MyApp/Post" },
        // No base schema behind the `?` variant
        "Post.Unknown": { input: "MyApp/Missing?" }
      },
      schemas
    );
    assert.ok(result.includes("rpc Patch(Post) returns (Post);"), result);
    assert.ok(result.includes("rpc Unknown(google.protobuf.Empty) returns (google.protobuf.Empty);"), result);
    assert.strictEqual(result.split("message Post {").length, 2, "the message is generated once");
    assert.ok(result.includes("fromRegistry"), "the registry schema wins over a local definition");
    assert.ok(!result.includes("fromDefinitions"));
  }

  @test
  messageNameWithoutAnyIdentifierCharacter() {
    const result = generateProto(
      { "Odd.Get": { input: "MyApp/___" } },
      { "MyApp/___": { type: "object", properties: { id: { type: "string" } } } }
    );
    assert.ok(result.includes("message Empty {"), result);
    assert.ok(result.includes("rpc Get(Empty) returns (google.protobuf.Empty);"), result);
  }

  @test
  nestedMessageNameAlreadyGeneratedIsReused() {
    const schemas: Record<string, JSONSchema7> = {
      "MyApp/PostMeta": { type: "object", properties: { fromSchema: { type: "string" } } },
      "MyApp/Post": {
        type: "object",
        properties: { meta: { type: "object", properties: { fromNested: { type: "string" } } } }
      }
    };
    const result = generateProto(
      { "Post.Meta": { output: "MyApp/PostMeta" }, "Post.Get": { output: "MyApp/Post" } },
      schemas
    );
    assert.strictEqual(result.split("message PostMeta {").length, 2, "only one PostMeta message");
    assert.ok(result.includes("optional PostMeta meta = 1;"), result);
    assert.ok(result.includes("fromSchema"));
    assert.ok(!result.includes("fromNested"));
  }

  @test
  everyFieldHasPresence() {
    const result = generateProto(
      { "Task.Create": { input: "Task" } },
      {
        Task: {
          type: "object",
          properties: {
            done: { type: "boolean" },
            tags: { type: "array", items: { type: "string" } },
            name: { type: "string" },
            _name: { type: "string" }
          },
          required: ["done", "tags"]
        }
      }
    );
    // A list has none, and proto3 refuses the keyword on it. `optional` on `name` would declare a second `_name`
    assert.ok(
      result.includes(
        "message Task {\n  optional bool done = 1;\n  repeated string tags = 2;\n  string name = 3;\n  optional string _name = 4;\n}"
      ),
      result
    );
  }

  @test
  updateMaskOfTheRequests() {
    const generate = (properties: any, method = "modelPatch") =>
      generateProto(
        {
          "Task.Create": { input: "Task?" },
          "Task.Patch": { input: "Task?", method },
          "Task.Update": { input: "Task?", method }
        },
        { Task: { type: "object", properties } }
      );
    const string = { type: "string" };
    const mask = (name: string) => `  optional google.protobuf.FieldMask ${name} = 536870911;\n}`;
    const plain = generate({ name: string });
    assert.ok(plain.includes(`optional string name = 1;\n${mask("update_mask")}`), plain);
    assert.strictEqual(plain.split("FieldMask").length, 2);
    // An attribute keeps its name, and its number
    const taken = generate({ update_mask: string, updateMask2: string });
    assert.ok(
      taken.includes(`optional string update_mask = 1;\n  optional string updateMask2 = 2;\n${mask("update_mask_3")}`),
      taken
    );
    assert.ok(!generate({ name: string }, "other").includes("FieldMask"));
    assert.ok(
      generateProto({ "T.Patch": { input: "Free", method: "modelPatch" } }, { Free: {} }).includes(mask("update_mask"))
    );
  }

  @test
  namedTypesThatAreNotMessages() {
    const ref = (name: string) => ({ $ref: `#/definitions/${name}` });
    const definitions: any = {
      Labels: { type: "object", additionalProperties: { type: "string" } },
      Status: { type: "string", enum: ["a", "b"] },
      Names: { type: "array", items: { type: "string" } },
      Alias: ref("Status"),
      Loop: ref("Loop"),
      Tree: { type: "array", items: ref("Tree") },
      Point: { type: "object", properties: { x: { type: "number" } } }
    };
    const properties = Object.fromEntries(Object.keys(definitions).map(name => [name.toLowerCase(), ref(name)]));
    const lists = { points: { type: "array", items: ref("Point") }, states: { type: "array", items: ref("Status") } };
    const result = generateProto(
      { "Task.Create": { input: "Task" } },
      { Task: { type: "object", properties: { ...properties, ...lists } as any, definitions } }
    );
    for (const field of [
      "optional google.protobuf.Struct labels = 1;",
      "optional string status = 2;",
      "repeated string names = 3;",
      "optional string alias = 4;",
      "repeated google.protobuf.Struct tree = 6;",
      "optional Point point = 7;",
      "repeated Point points = 8;",
      "repeated string states = 9;"
    ]) {
      assert.ok(result.includes(field), `${field}\n${result}`);
    }
  }
}
