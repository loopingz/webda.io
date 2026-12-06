import { Linter, RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";
import plugin from "./index.js";
import { extendsServiceByType } from "./rules/no-manual-service-instantiation.js";
import {
  findDecorator,
  findEnclosingClass,
  getCalleeName,
  getClassExtendsName,
  getDecoratorName,
  hasJsDocTag,
  isModelClass,
  isServiceClass,
  walk
} from "./utils.js";

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({
  languageOptions: {
    parser: tseslint.parser as any,
    parserOptions: {
      ecmaVersion: 2022,
      sourceType: "module"
    }
  }
});

describe("@webda/eslint-plugin rules", () => {
  tester.run("prefer-operation-over-route", plugin.rules["prefer-operation-over-route"], {
    valid: [
      `class MyService extends Service {
        @Operation()
        async doWork(ctx: OperationContext<MyInput, MyOutput>) {}
      }`,
      `class MyModel extends CoreModel {
        @Action()
        async publish(ctx: OperationContext<void, void>) {}
      }`,
      `class PlainClass {
        @Webda.Operation()
        async ok() {}
      }`,
      // Raw body, status, headers, redirects and streams need a route
      `class Hooks extends Service {
        @Route("/hook", ["POST"])
        async hook(ctx: WebContext) { const body = await ctx.getRawInputAsString(); }
      }`,
      `class Pages extends Service {
        @Route("/page", "GET")
        async page(ctx: WebContext) { ctx.writeHead(200, { "Content-Type": "text/html" }); ctx.write("<p/>"); }
      }`,
      `class Login extends Service {
        @Route("/login", ["GET"])
        async login(ctx: WebContext) { await ctx.redirect("/home"); }
      }`,
      `class Blobs extends Service {
        @Route("/blob", ["GET", "HEAD"])
        async blob(ctx: WebContext) {}
      }`,
      {
        code: `class Feed extends Service {
          @Route("/feed", ["GET"])
          async feed(ctx: WebContext) { sendEvents(ctx); }
        }`,
        options: [{ rawHttpCalls: ["sendEvents"] }]
      }
    ],
    invalid: [
      {
        code: `class MyService extends Service {
          @Route("/json", ["POST"])
          async json(ctx: WebContext) { const body = await ctx.getRequestBody(); ctx.write({ ok: body.ok }); }
        }`,
        errors: [{ messageId: "preferOperation" }]
      },
      {
        code: `class MyService extends Service {
          @Route
          undecorated(ctx: WebContext) {}
        }`,
        errors: [{ messageId: "preferOperation" }]
      },
      {
        code: `class MyService extends Service {
          @Route("/bare")
          bare(ctx: WebContext) { this[name](); }
        }`,
        errors: [{ messageId: "preferOperation" }]
      },
      {
        code: `class MyService extends Service {
          @Route("/hello", ["GET"])
          hello(ctx: WebContext) {}
        }`,
        errors: [{ messageId: "preferOperation" }]
      },
      {
        code: `class MyModel extends CoreModel {
          @Route("/custom", ["POST"])
          custom(ctx: WebContext) {}
        }`,
        errors: [{ messageId: "preferAction" }]
      }
    ]
  });

  tester.run("operation-typing", plugin.rules["operation-typing"], {
    valid: [
      `class MyService extends Service {
        @Operation()
        async run(ctx: OperationContext<InputDto, OutputDto>) {}
      }`,
      `class MyService extends Service {
        @Operation()
        async ping(name: string): Promise<string> { return name; }
      }`,
      `class MyService extends Service {
        @Operation()
        async handle(ctx: WebContext) {}
        helper() {}
      }`
    ],
    invalid: [
      {
        code: `class MyService extends Service {
          @Operation()
          async run(ctx: OperationContext) {}
        }`,
        errors: [{ messageId: "untypedContext" }]
      },
      {
        code: `class MyService extends Service {
          @Operation()
          async ping(name: string) { return name; }
        }`,
        errors: [{ messageId: "missingReturnType" }]
      },
      {
        code: `class MyModel extends CoreModel {
          @Action
          async act(name: string) { return name; }
        }`,
        errors: [{ messageId: "missingReturnType" }]
      }
    ]
  });

  tester.run("model-extends-core-model", plugin.rules["model-extends-core-model"], {
    valid: [
      {
        filename: "src/models/user.model.ts",
        code: `export class UserModel extends CoreModel { name: string = ""; }`
      },
      {
        filename: "src/models/post.model.ts",
        code: `export class PostModel extends OwnerModel { title: string = ""; }`
      },
      {
        filename: "src/services/helper.ts",
        code: `export class PlainHelper { help() {} }`
      },
      {
        filename: "src/models/base.model.ts",
        code: `export abstract class BaseModel {} export class HelperDto {} export class CustomModel extends CoreModel {}`
      },
      {
        filename: "src/models/sub.model.ts",
        code: `export class SubModel extends Webda.CoreModel {}`
      }
    ],
    invalid: [
      {
        filename: "src/models/item.model.ts",
        code: `export class ItemModel { id: string = ""; }`,
        errors: [{ messageId: "mustExtendModel" }]
      }
    ]
  });

  tester.run("model-action-decorator", plugin.rules["model-action-decorator"], {
    valid: [
      `class PostModel extends CoreModel {
        @Action()
        async publish(ctx: OperationContext<void, void>) {}
      }`,
      `class PostModel extends CoreModel {
        private helper(ctx: OperationContext) {}
        canAct(ctx: OperationContext) {}
        authorizeClientEvent(ctx: OperationContext) {}
      }`,
      `class TaskModel extends OwnerModel {
        prepareCreate(context: OperationContext) {}
        static getPermissionQuery(context: OperationContext) { return null; }
      }`,
      `class NotAModel {
        async run(ctx: OperationContext) {}
      }`,
      `class PostModel extends CoreModel {
        syncHelper(id: string) {}
      }`
    ],
    invalid: [
      {
        code: `class PostModel extends CoreModel {
          async publish(ctx: OperationContext<void, void>) {}
        }`,
        errors: [{ messageId: "missingActionDecorator" }]
      },
      {
        code: `class PostModel extends CoreModel {
          async ["computed"](ctx: WebContext) {}
        }`,
        errors: [{ messageId: "missingActionDecorator" }]
      }
    ]
  });

  tester.run("no-manual-service-instantiation", plugin.rules["no-manual-service-instantiation"], {
    valid: [
      {
        filename: "src/services/app.service.ts",
        code: `const svc = this.getService<MailerService>("Mailer");`
      },
      {
        filename: "src/services/app.service.spec.ts",
        code: `const svc = new MailerService(app, "mailer", {});`
      },
      {
        filename: "src/services/app.service.ts",
        code: `const params = new MyServiceParameters({});`
      },
      {
        filename: "src/services/app.service.ts",
        code: `const custom = new AllowedService();`,
        options: [{ allowedClasses: ["AllowedService"] }]
      },
      {
        filename: "src/services/app.service.ts",
        code: `const dyn = new (getFactory())();`
      },
      // A plain helper class named like a store, declared in the file
      {
        filename: "src/services/app.service.ts",
        code: `const leases = new LeaseStore("leases.json");
        export class LeaseStore { constructor(readonly path: string) {} }`
      },
      {
        filename: "src/services/app.service.ts",
        code: `class ReceiptStore implements StopReceipts {}
        class Self extends Self {}
        const a = new ReceiptStore(); const b = new Self();`
      }
    ],
    invalid: [
      {
        filename: "src/services/app.service.ts",
        code: `class Base extends Service {}
        class Mine extends Base {}
        const helper = new Mine("mine", {});`,
        errors: [{ messageId: "noManualNew" }]
      },
      {
        filename: "src/services/app.service.ts",
        code: `const Anonymous = class Cache extends Store {}; const c = new Cache();`,
        errors: [{ messageId: "noManualNew" }]
      },
      {
        filename: "src/services/app.service.ts",
        code: `const svc = new MailerService(app, "mailer", {});`,
        errors: [{ messageId: "noManualNew" }]
      },
      {
        filename: "src/services/app.service.ts",
        code: `const store = new MemoryStore(app, "store", {});`,
        errors: [{ messageId: "noManualNew" }]
      },
      {
        filename: "src/services/app.service.ts",
        code: `const nsSvc = new Webda.MailerService(app, "mailer", {});`,
        errors: [{ messageId: "noManualNew" }]
      }
    ]
  });

  tester.run("no-service-constructor-di", plugin.rules["no-service-constructor-di"], {
    valid: [
      `class MyService extends Service {
        constructor(webda: any, name: string, params: any) {
          super(webda, name, params);
          other.getService("Mailer");
        }
        async resolve() {
          await super.resolve();
          this.mailer = this.getService("Mailer");
        }
      }`,
      `class PlainClass {
        constructor() { this.getService("X"); }
      }`
    ],
    invalid: [
      {
        code: `class MyService extends Service {
          constructor(webda: any, name: string, params: any) {
            super(webda, name, params);
            this.mailer = this.getService("Mailer");
          }
        }`,
        errors: [{ messageId: "noGetServiceInConstructor" }]
      }
    ]
  });

  tester.run("service-bean-decorator", plugin.rules["service-bean-decorator"], {
    valid: [
      `@Bean
      export class MyService extends Service {}`,
      `export abstract class BaseService extends Service {}`,
      `class InternalService extends Service {}`,
      `export class PlainUtility {}`,
      `/**
       * Registered by the compiler
       * @WebdaModda
       */
      export class ModdaService extends Service {}`,
      `/** @Bean */
      export default class DefaultService extends Service {}`
    ],
    invalid: [
      {
        code: `export class MyService extends Service {}`,
        errors: [{ messageId: "missingBeanDecorator" }]
      },
      {
        code: `/** A service, @WebdaModdaLike is not a tag */
        // @WebdaModda in a line comment does not register it
        export class MyService extends Service {}`,
        errors: [{ messageId: "missingBeanDecorator" }]
      }
    ]
  });

  tester.run("prefer-use-log", plugin.rules["prefer-use-log"], {
    valid: [
      {
        filename: "src/services/app.service.ts",
        code: `const log = useLog("App"); log.info("hello");`
      },
      {
        filename: "src/services/app.service.spec.ts",
        code: `console.log("debug in test");`
      }
    ],
    invalid: [
      {
        filename: "src/services/app.service.ts",
        code: `console.log("hello");`,
        errors: [{ messageId: "preferUseLog" }]
      }
    ]
  });

  tester.run("prefer-webda-error", plugin.rules["prefer-webda-error"], {
    valid: [
      {
        filename: "src/services/app.service.ts",
        code: `throw new WebdaError.BadRequest("invalid");`
      },
      {
        filename: "src/services/app.service.spec.ts",
        code: `throw new Error("test failure");`
      }
    ],
    invalid: [
      {
        filename: "src/services/app.service.ts",
        code: `throw new Error("bad");`,
        errors: [{ messageId: "preferWebdaError" }]
      }
    ]
  });

  tester.run("prefer-model-permissions", plugin.rules["prefer-model-permissions"], {
    valid: [
      // The model decides: checkModelPermission / queryModelWithPermissions
      `class Tasks extends Service {
        @Operation()
        async done(uuid: string) {
          const task = await Task.ref(uuid).get();
          await checkModelPermission(task, "done", this.caller());
          await task.patch({ done: true });
        }
      }`,
      // Several models: a cross-model workflow belongs in a service
      `class Imports extends Service {
        @Operation()
        async importBoard(board: string) {
          const owner = this.caller();
          const created = await Board.create({ owner, name: board });
          await Column.create({ board: created.uuid });
        }
      }`,
      // No hand-written check
      `class Stats extends Service {
        @Operation()
        async count() { return (await Task.query("done = false")).results.length; }
      }`,
      // Not an operation, and not a service
      `class Tasks extends Service {
        async load(uuid: string) { this.caller(); return Task.ref(uuid).get(); }
      }`,
      `class Helper {
        @Operation()
        async load(uuid: string) { this.caller(); return Task.ref(uuid).get(); }
      }`,
      // A global class is not a model; a guard on another object is not ours
      `class Tasks extends Service {
        @Operation()
        async keys() { other.caller(); this.caller(); Task[verb](); return Object.create(null); }
      }`,
      `class Mail extends Service {
        @Operation()
        async me() { const user = await User.ref(this.caller()).get(); return user.roles; }
      }`,
      {
        code: `class Vault extends Service {
          @Operation()
          async secret(name: string) { const owner = this.caller(); return Secret.ref(owner + name).get(); }
        }`,
        options: [{ allowedModels: ["Secret"] }]
      }
    ],
    invalid: [
      {
        code: `class Templates extends Service {
          @Operation()
          async get(uuid: string) {
            const template = await Template.ref(uuid).get();
            if (template.owner !== this.caller()) throw new WebdaError.Forbidden("no");
            return template;
          }
        }`,
        errors: [{ messageId: "preferModelPermissions", data: { name: "get", guard: ".owner !==", model: "Template" } }]
      },
      // The guard and the persistence live in helpers of the same class
      {
        code: `/** @WebdaModda */
        export class Policies extends Bean {
          @Operation()
          async update(id: string, data: any) {
            const policy = await this.owned(id);
            await policy.patch(data);
            await this.reload(id);
          }
          private async owned(id: string) {
            const policy = await this.load(id);
            return policy;
          }
          private async load(id: string) { return useRepository(Policy).get(id); }
          private async reload(id: string) { await this.load(id); return this.load(id); }
          private static unrelated() {}
        }`,
        errors: [{ messageId: "preferModelPermissions", data: { name: "update", guard: "owned()", model: "Policy" } }]
      },
      // Reading the caller's User does not make it a cross-model workflow
      {
        code: `class Templates extends Service {
          @Operation()
          async drop(uuid: string) {
            const user = await User.ref(this.caller()).get();
            await Template.ref(uuid).delete();
          }
        }`,
        errors: [{ messageId: "preferModelPermissions", data: { name: "drop", guard: "caller()", model: "Template" } }]
      },
      // An inline ownership comparison
      {
        code: `@Bean
        class Shares {
          @Operation()
          async ["unshare"](id: string) {
            const share = await Share.ref(id).get();
            if (useContext().getCurrentUserId() != share.createdBy) throw new Error("no");
            await share.delete();
          }
        }`,
        errors: [
          { messageId: "preferModelPermissions", data: { name: "<computed>", guard: ".createdBy !=", model: "Share" } }
        ]
      },
      {
        code: `class Tasks extends Service {
          @Operation()
          async mine() { const user = whoAmI(); return Task.query("owner = '" + user + "'"); }
        }`,
        options: [{ guards: ["whoAmI"] }],
        errors: [{ messageId: "preferModelPermissions" }]
      }
    ]
  });

  it("no-manual-service-instantiation resolves services through the type checker", () => {
    const named = (name: string, bases: any[] = []) => ({ getSymbol: () => ({ getName: () => name }), bases });
    const service = named("Service");
    const store = named("Store", [service]);
    const helper = named("LeaseStore");
    const checker = (instance: any) => ({
      getTypeAtLocation: () => ({ getConstructSignatures: () => [{ getReturnType: () => instance }] }),
      getBaseTypes: (type: any) => type.bases
    });
    expect(extendsServiceByType(checker(named("MemoryStore", [store, store])), {})).toBe(true);
    expect(extendsServiceByType(checker(helper), {})).toBe(false);
    expect(extendsServiceByType({ getTypeAtLocation: () => ({}) }, {})).toBeUndefined();
    expect(extendsServiceByType({ ...checker(helper), getBaseTypes: () => undefined }, {})).toBe(false);
    expect(extendsServiceByType(checker(undefined), {})).toBe(false);
  });

  it("no-manual-service-instantiation uses type information when the parser provides it", () => {
    const linter = new Linter({ configType: "flat" });
    const lint = (isService: boolean) =>
      linter.verify(
        `const leases = new LeaseStore("leases.json");`,
        {
          files: ["**/*.ts"],
          plugins: { webda: plugin },
          languageOptions: {
            parser: {
              ...(tseslint.parser as any),
              parseForESLint: (code: string, options: any) => {
                const result = (tseslint.parser as any).parseForESLint(code, options);
                const service = { getSymbol: () => ({ getName: () => (isService ? "Service" : "Other") }) };
                result.services = {
                  ...result.services,
                  esTreeNodeToTSNodeMap: new Map(),
                  program: {
                    getTypeChecker: () => ({
                      getTypeAtLocation: () => ({ getConstructSignatures: () => [{ getReturnType: () => service }] }),
                      getBaseTypes: () => []
                    })
                  }
                };
                return result;
              }
            }
          },
          rules: { "webda/no-manual-service-instantiation": "error" }
        } as any,
        "src/app.ts"
      );
    expect(lint(false)).toHaveLength(0);
    expect(lint(true)).toHaveLength(1);
  });

  it("utils handle edge cases gracefully", () => {
    expect(hasJsDocTag(undefined, {}, ["Bean"])).toBe(false);
    expect(getCalleeName({ callee: { type: "MemberExpression", computed: true } })).toBeUndefined();
    expect(getCalleeName(undefined)).toBeUndefined();
    walk(undefined, () => {
      throw new Error("not called");
    });
    expect(getDecoratorName(null)).toBeUndefined();
    expect(getDecoratorName({ expression: { type: "Literal" } })).toBeUndefined();
    expect(findDecorator({}, "Operation")).toBeUndefined();
    expect(getClassExtendsName({})).toBeUndefined();
    expect(
      getClassExtendsName({
        superClass: { type: "MemberExpression", property: { type: "Identifier", name: "CoreModel" } }
      })
    ).toBe("CoreModel");
    expect(getClassExtendsName({ superClass: { type: "CallExpression" } })).toBeUndefined();
    expect(isModelClass({})).toBe(false);
    expect(isServiceClass({})).toBe(false);
    expect(findEnclosingClass({})).toBeUndefined();
  });
});
