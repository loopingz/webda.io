import { suite, test } from "@webda/test";
import assert from "assert";
import { operationIdSegment, TransformCase, TransformCaseType } from "./index.js";

@suite
class CaseTest {
  @test
  transformName() {
    let t: TransformCaseType = "camelCase";
    assert.strictEqual(TransformCase("Users", t), "users");
    assert.strictEqual(TransformCase("Users_Test", t), "usersTest");
    assert.strictEqual(TransformCase("UsersTest", t), "usersTest");
    t = "lowercase";
    assert.strictEqual(TransformCase("Users", t), "users");
    assert.strictEqual(TransformCase("Users_Test", t), "users_test");
    assert.strictEqual(TransformCase("UsersTest", t), "userstest");
    t = "none";
    assert.strictEqual(TransformCase("Users", t), "Users");
    assert.strictEqual(TransformCase("Users_Test", t), "Users_Test");
    assert.strictEqual(TransformCase("UsersTest", t), "UsersTest");
    t = "snake_case";
    assert.strictEqual(TransformCase("Users", t), "users");
    assert.strictEqual(TransformCase("Users_Test", t), "users_test");
    assert.strictEqual(TransformCase("Users-Test", t), "users_test");
    assert.strictEqual(TransformCase("UsersTest", t), "users_test");
    assert.strictEqual(TransformCase("U_Test", t), "u_test");
    t = "PascalCase";
    assert.strictEqual(TransformCase("users", t), "Users");
    assert.strictEqual(TransformCase("users_test", t), "UsersTest");
    assert.strictEqual(TransformCase("UsersTest", t), "UsersTest");
    t = "kebab-case";
    assert.strictEqual(TransformCase("Users", t), "users");
    assert.strictEqual(TransformCase("Users_Test", t), "users-test");
    assert.strictEqual(TransformCase("UsersTest", t), "users-test");
    t = "ENV_VAR";
    assert.strictEqual(TransformCase("Users", t), "USERS");
    assert.strictEqual(TransformCase("Users_Test", t), "USERS_TEST");
    assert.strictEqual(TransformCase("UsersTest", t), "USERS_TEST");
  }

  @test
  operationIdSegments() {
    assert.strictEqual(operationIdSegment("outputs"), "Outputs");
    assert.strictEqual(operationIdSegment("profilePicture"), "ProfilePicture");
    // The leading characters that are not letters are dropped
    assert.strictEqual(operationIdSegment("_outputs"), "Outputs");
    assert.strictEqual(operationIdSegment("__my_files"), "MyFiles");
    assert.strictEqual(operationIdSegment("$1files"), "Files");
    // The other separators are camel-cased, digits are kept
    assert.strictEqual(operationIdSegment("my-files_v2$"), "MyFilesV2");
    assert.strictEqual(operationIdSegment("a_1b"), "A1b");
    // Nothing to build a segment from
    assert.throws(() => operationIdSegment("_1"), /"_1" contains no ASCII letter/);
    assert.throws(() => operationIdSegment(""), /"" contains no ASCII letter/);
  }
}
