import { ResourceAcl, Operation as Action, OperationContext, Shared, Store } from "@webda/core";
import type { Company } from "./company.model.js";
import { Model, ModelParent, WEBDA_PRIMARY_KEY } from "@webda/models";

/** Base model providing proxy and authorization stubs for the sample app. */
abstract class CoreModel extends Model {
  /**
   * Injected by Webda framework
   */
  // static $(key: string): ModelRefWithCreate<any> {
  //   return undefined;
  // }

  /**
   * Return a proxy wrapper for this model (identity by default).
   *
   * @returns the proxy
   */
  toProxy(): any {
    return this;
  }

  /**
   * Check whether the given action is permitted (always returns true).
   *
   * @param _context - the operation context
   * @param _action - the action to check
   * @returns true
   */
  async canAct(_context: OperationContext<any, any>, _action: string): Promise<boolean> {
    return true;
  }
}
/**
 * This file contains several empty methods to test our auto docs
 *
 * Abstract class should not be exported as model
 */
export abstract class AbstractProject<T> extends CoreModel {
  /**
   * Acls
   */
  acls: ResourceAcl;
  protected abstract method1(arg1: string, arg2: CoreModel, arg3: Store): Store;
}

/**
 * Test interface
 */
export interface Test {
  /**
   * Test2
   */
  test2: string;
}

/**
 * Test doc2 interface
 */
export interface TestDoc2 {
  /**
   * N
   */
  n: number;
}

/**
 * Project implementation
 * @WebdaModel
 */
export class Project extends AbstractProject<TestDoc2> implements Test, TestDoc2 {
  /**
   * [webda primary key]
   */
  [WEBDA_PRIMARY_KEY] = ["uuid"] as const;
  /**
   * Company
   */
  company: ModelParent<Company>;
  /**
   * Name
   */
  name: string;
  /**
   * Type
   */
  type: string;
  /**
   * Unique identifier
   */
  uuid: string;
  /**
   * N
   */
  n: number;
  /**
   * Test2
   */
  test2: string;
  /**
   * Test
   */
  test: Date;
  /** Create a new Project.
   * @param myparam - optional parameter
   */
  constructor(private myparam?: string) {
    super();
  }
  /**
   * My doc
   */
  protected protectMe: {
    /**
     * Some doc
     */
    test: string;
    /**
     * Other doc
     */
    n: number;
  };

  /**
   * Abstract method implementation returning null (test stub).
   *
   * @returns null
   */
  protected method1(): Store {
    return null;
  }

  /** Private no-op method for testing visibility handling. */
  private method2(): void {}

  /**
   * Return a hardcoded test object.
   *
   * @returns a test object
   */
  public method3(): { test: string; n: number } {
    return {
      test: "plop",
      n: 666
    };
  }

  /**
   * Return a union-typed value for testing schema generation.
   *
   * @returns a union-typed value
   */
  union(): string | CoreModel | number {
    return 1;
  }

  /**
   * Shared with the frontend SDK: runs in Node and in the browser
   *
   * @returns the name with its type
   */
  @Shared()
  displayName(): string {
    return this.type ? `${this.name} (${this.type})` : this.name;
  }

  /**
   * Shared with the frontend SDK, static
   *
   * @param projects - projects to sort
   * @returns the projects sorted by name
   */
  @Shared()
  static sortByName<T extends { name: string }>(projects: T[]): T[] {
    return [...projects].sort((a, b) => a.name.localeCompare(b.name));
  }
}

/** Subclass of Project with no additional fields, used for inheritance testing. */
export class SubProject extends Project {}

/**
 * Test of TypeParams
 */
export class AnotherSubProject<T, K extends Array<any> = any[]> extends Project {}

/**
 * Should not be added to the module as it is not exported
 */
class SubSubProject2 extends AnotherSubProject<Test, TestDoc2[]> {}

/**
 * Sub sub project3 implementation
 * @WebdaIgnore
 */
export class SubSubProject3 extends AnotherSubProject<Test, TestDoc2[]> {}

/** Concrete sub-sub-project with custom actions for testing action exposure. */
export class SubSubProject extends AnotherSubProject<Test, TestDoc2[]> {
  /**
   * Reference to unexported subclass used for compiler test coverage
   */
  static readonly _unexportedSubclass = SubSubProject2;
  /**
   * Attribute1
   */
  attribute1: string;
  /**
   * Sample action taking a string parameter.
   *
   * @param param - the action parameter
   */
  @Action()
  action(
    /**
     * My param
     */
    param: string
  ): void {}

  /**
   * Action accepting a partial project payload.
   *
   * @param project - partial project data
   */
  @Action()
  action2(project: Partial<Project>): void {}

  /**
   * Action accepting a full project payload.
   *
   * @param project - project data
   */
  @Action()
  action3(project: Project): void {}

  /**
   * Action accepting a string argument.
   *
   * @param toto - string argument
   */
  @Action()
  action4(toto: string): void {}
}
