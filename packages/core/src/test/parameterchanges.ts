import * as assert from "assert";
import { readFileSync } from "fs";
import { join } from "path";
import type { Service } from "../services/service.js";

/**
 * What a change of the configuration does to the parameters of a service that do not follow it
 */
export interface ParameterChanges {
  /** The ones that keep their value until the next start */
  restart: string[];
  /** The ones that are applied with a warning: the service does not declare that it follows them */
  warned: string[];
}

/**
 * Read what a service declares about its parameters, and check that each name is one of its schema
 *
 * A package compares the result with the lists it expects: a new parameter has to be put in one of them, or in
 * `getLiveParameters()`.
 * @param type - the identifier of the service in the module of the package
 * @param clazz - its class
 * @param folder - the folder of the package
 * @returns the parameters that do not follow a change
 */
export function getParameterChanges(
  type: string,
  clazz: { prototype: Service },
  folder: string = process.cwd()
): ParameterChanges {
  const { moddas, beans } = JSON.parse(readFileSync(join(folder, "webda.module.json"), "utf8"));
  const schema = (moddas?.[type] ?? beans?.[type])?.Schema;
  assert.ok(schema, `${type} is not in the module of ${folder}`);
  const names = Object.keys(schema.properties ?? {}).filter(name => name !== "type" && name !== "openapi");
  const restart = clazz.prototype.getStartParameters.call(Object.create(clazz.prototype));
  const live = clazz.prototype.getLiveParameters.call(Object.create(clazz.prototype));
  const declared = [...restart, ...live];
  assert.deepStrictEqual(
    declared.filter((name, index) => !names.includes(name) || declared.indexOf(name) !== index),
    [],
    `${type} declares a parameter twice, or one that it does not have`
  );
  return { restart, warned: names.filter(name => !declared.includes(name)) };
}
