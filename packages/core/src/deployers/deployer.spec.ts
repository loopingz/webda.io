import { suite, test } from "@webda/test";
import * as assert from "assert";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { WebdaAsyncStorageTest } from "../test/asyncstorage.js";
import { setApplication } from "../application/hooks.js";
import { getDeploymentVariables, resolveDeploymentVariables, runCommand } from "./deployer.js";

@suite
class DeploymentVariablesTest extends WebdaAsyncStorageTest {
  async beforeEach(): Promise<void> {
    process.env.GIT_INFO = Buffer.from(
      JSON.stringify({ commit: "abcdef", branch: "main", short: "abc", tag: "", tags: [], version: "1.0.1+snap" })
    ).toString("base64");
    process.env.DEPLOYER_TEST_SECRET = "secret";
    setApplication({
      applicationPath: "/app",
      getCurrentDeployment: () => "Production",
      getConfiguration: () => ({ services: { Stack: { type: "Webda/CloudFormationDeployer" } } }),
      getProjectInfo: () =>
        ({
          package: { name: "myapp", version: "1.0.0", description: "My app" },
          webda: { namespace: "MyApp" },
          deployment: { name: "Production" }
        }) as any
    } as any);
  }

  async afterEach(): Promise<void> {
    delete process.env.GIT_INFO;
    delete process.env.DEPLOYER_TEST_SECRET;
  }

  @test
  variables() {
    const deployer = { getName: () => "Stack", getParameters: () => ({ StackName: "${deployer.name}-stack" }) };
    const variables = getDeploymentVariables(deployer, { extra: "value" });
    assert.strictEqual(variables.deployment, "Production");
    assert.deepStrictEqual(variables.deployer, { name: "Stack", type: "Webda/CloudFormationDeployer" });
    assert.deepStrictEqual(variables.resources, { StackName: "${deployer.name}-stack" });
    assert.strictEqual(variables.package.name, "myapp");
    assert.strictEqual(variables.webda.namespace, "MyApp");
    assert.strictEqual(variables.git.commit, "abcdef");
    assert.strictEqual(variables.env.DEPLOYER_TEST_SECRET, "secret");
    assert.strictEqual(variables.extra, "value");
    assert.ok(variables.now > 0);
  }

  @test
  gitInformationIsReadOncePerApplication() {
    const first = getDeploymentVariables().git;
    // The same application gets the same object, without reading the repository again
    assert.strictEqual(getDeploymentVariables({ getName: () => "Other" }).git, first);
    // A changed GIT_INFO is followed
    process.env.GIT_INFO = Buffer.from(JSON.stringify({ commit: "123456" })).toString("base64");
    assert.strictEqual(getDeploymentVariables().git.commit, "123456");
  }

  @test
  variablesOfAnApplicationWithoutProject() {
    delete process.env.GIT_INFO;
    setApplication({
      getCurrentDeployment: () => undefined,
      getConfiguration: () => ({}),
      getProjectInfo: () => undefined
    } as any);
    const variables = getDeploymentVariables();
    assert.strictEqual(variables.deployment, "");
    assert.deepStrictEqual(variables.deployer, { name: "", type: undefined });
    assert.deepStrictEqual(variables.resources, {});
    assert.deepStrictEqual(variables.package, {});
    assert.deepStrictEqual(variables.webda, {});
    // Without GIT_INFO nor application path, the repository of the current folder is read
    assert.strictEqual(typeof variables.git.commit, "string");
    assert.strictEqual(getDeploymentVariables().git, variables.git);
  }

  @test
  resolve() {
    const deployer = { getName: () => "Stack", getParameters: () => ({}) };
    const variables = getDeploymentVariables(deployer);
    const parameters = {
      StackName: "${deployer.name}-${deployment}",
      AssetsPrefix: "${deployment}/${deployer.name}/",
      Image: "registry/${package.name}:${git.version}",
      Secret: "${env.DEPLOYER_TEST_SECRET}",
      Nested: { list: ["${package.version}", 12, true], keep: "plain" }
    };
    assert.deepStrictEqual(resolveDeploymentVariables(parameters, variables), {
      StackName: "Stack-Production",
      AssetsPrefix: "Production/Stack/",
      Image: "registry/myapp:1.0.1+snap",
      Secret: "secret",
      Nested: { list: ["1.0.0", 12, true], keep: "plain" }
    });
    // The source is not modified
    assert.strictEqual(parameters.StackName, "${deployer.name}-${deployment}");
    assert.strictEqual(resolveDeploymentVariables("${package.description}", variables), "My app");
  }
}

// Relies on POSIX commands and shell expansion
@suite("RunCommandTest", { execution: process.platform === "win32" ? "skip" : "default" })
class RunCommandTest {
  @test
  async success() {
    const result = await runCommand("cat", { stdin: "hello" });
    assert.deepStrictEqual(result, { status: 0, output: "hello", error: "" });
    // The input can carry secrets, a Kubernetes manifest for instance: only its size is logged
    const logger = new MemoryLogger(useWorkerOutput(), "DEBUG");
    await runCommand("cat", { stdin: "plain-secret" });
    logger.close();
    const logs = JSON.stringify(logger.getLogs());
    assert.ok(logs.includes("12 characters of stdin"));
    assert.ok(!logs.includes("plain-secret"));
    assert.strictEqual((await runCommand("pwd", { cwd: "/" })).output.trim(), "/");
    assert.strictEqual((await runCommand("echo $WEBDA_RUN_TEST", { env: { WEBDA_RUN_TEST: "ok" } })).output, "ok\n");
  }

  @test
  async failure() {
    await assert.rejects(
      () => runCommand("echo out; echo err >&2; exit 3"),
      (err: any) => err.status === 3 && err.output === "out\n" && err.error === "err\n"
    );
    assert.deepStrictEqual(await runCommand("exit 2", { resolveOnError: true }), { status: 2, output: "", error: "" });
  }

  @test
  async killedCommandIsAFailure() {
    // A command ended by a signal has no exit code
    const result = await runCommand("kill -9 $$", { resolveOnError: true });
    assert.strictEqual(result.status, 1);
    await assert.rejects(
      () => runCommand("kill -9 $$"),
      (err: any) => err.status === 1
    );
  }
}
