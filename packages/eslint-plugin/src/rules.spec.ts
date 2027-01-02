import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Linter, RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";
import plugin from "./index.js";
import {
  findDecorator,
  findEnclosingClass,
  getClassExtendsName,
  getDecoratorName,
  isModelClass,
  isServiceClass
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
      }`
    ],
    invalid: [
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
      }
    ],
    invalid: [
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

  tester.run("model-attribute-visibility", plugin.rules["model-attribute-visibility"], {
    valid: [
      `class User extends CoreModel {
        login: string;
        /** @readOnly */
        _lastLogin: Date;
        /** @readonly */
        _lowercase: Date;
        readonly _modifier: string;
        /** @createdAt */
        _creationDate: Date;
        /** @updatedAt */
        _lastUpdate: Date;
        /** @critical */
        __key: string;
        /**
         * Password hash
         * @serverOnly
         */
        __password: string;
        /** @SchemaIgnore */
        __ignored: string;
        /** @serverOnly */
        @Encrypted
        __decorated: string;
        protected _protected: string;
        private __private: string;
        static __static: string;
        ["__computed"]: string;
        _method() {}
      }`,
      `class Plain { _field: string; __field: string; }`,
      `class MyService extends Service { __field: string; }`,
      // A behavior: its `_` attributes are never written by a client
      `/**
        * Password credential
        * @WebdaBehavior Webda/Password
        */
       export class Password {
         /** @serverOnly */
         __hash?: string;
         _changedAt?: number;
       }`,
      `/** Not a behavior */
       export class Holder { __hash?: string; }`,
      // A class expression is neither a model nor a behavior
      `const Holder = class { __hash?: string; };`
    ],
    invalid: [
      {
        code: `class User extends CoreModel { __password: string; }`,
        errors: [{ messageId: "missingServerOnly" }]
      },
      {
        // A model of the framework whose name does not end with Model
        code: `class Admin extends User { _groups: string[]; }`,
        errors: [{ messageId: "missingReadOnly" }]
      },
      {
        code: `class Task extends OwnerModel {
          /** Last update */
          _lastUpdate: Date;
          // @serverOnly in a line comment is not JSDoc
          __secret: string;
          /** @readOnly is not enough for a server-only attribute */
          __other: string;
        }`,
        errors: [
          { messageId: "missingReadOnly" },
          { messageId: "missingServerOnly" },
          { messageId: "missingServerOnly" }
        ]
      },
      {
        code: `/**
          * Password credential
          * @WebdaBehavior Webda/Password
          */
         export class Password { __hash?: string; }`,
        errors: [{ messageId: "missingServerOnly" }]
      },
      {
        code: `/** @WebdaBehavior Webda/Secret */
         class Secret { __value?: string; }`,
        errors: [{ messageId: "missingServerOnly" }]
      },
      {
        code: `/** @WebdaBehavior Webda/Secret */
         @Sealed
         export default class Secret { __value?: string; }`,
        errors: [{ messageId: "missingServerOnly" }]
      }
    ]
  });

  tester.run("no-load-parameters", plugin.rules["no-load-parameters"], {
    valid: [
      `class MyParameters extends ServiceParameters {
        load(params: any = {}) { return super.load(params); }
      }`,
      `class MyService extends Service<MyParameters> {
        resolve() { return super.resolve(); }
      }`,
      `class Plain { loadParameters(params: any) { return params; } }`,
      `class MyService extends Service { static loadParameters(params: any) { return params; } }`,
      `class MyService extends Service { ["loadParameters"](params: any) { return params; } }`
    ],
    invalid: [
      {
        code: `class MyService extends Service<MyParameters> {
          loadParameters(params: any) { return new MyParameters().load(params); }
        }`,
        errors: [{ messageId: "noLoadParameters" }]
      },
      {
        code: `class MyStore extends MemoryStore { loadParameters(params: any) { return params; } }`,
        errors: [{ messageId: "noLoadParameters" }]
      }
    ]
  });

  tester.run("prefer-default-tag", plugin.rules["prefer-default-tag"], {
    valid: [
      // Computed, templated or object defaults stay in load()
      `class MyParameters extends ServiceParameters {
        load(params: any = {}) {
          super.load(params);
          this.ttl ??= this.keepAlive * 2;
          this.zip ??= "dist/\${package.version}.zip";
          this.options ??= {};
          this.level ??= process.env.LEVEL;
          this.pattern ??= /a/;
          if (this.x) { this.y ??= 1; }
          this[name] ??= 1;
          other.x ??= 1;
          this.count = 30;
          return this;
        }
      }`,
      `class MyParameters extends ServiceParameters { static load() { this.x ??= 1; } }`,
      `class MyParameters extends ServiceParameters { init() { this.x ??= 1; } }`,
      `class Plain { load() { this.x ??= 1; } }`,
      `class Other extends Service { load() { this.x ??= 1; } }`
    ],
    invalid: [
      {
        code: `class MyParameters extends ServiceParameters {
          load(params: any = {}) {
            super.load(params);
            this.expire ??= 30;
            this.url ??= "/route";
            this.offset ??= -1;
            this.enabled ??= false;
            this.tags ??= ["a", "b"];
            this.name ??= \`plain\`;
            return this;
          }
        }`,
        errors: [
          { messageId: "preferDefaultTag", data: { name: "expire", value: "30" } },
          { messageId: "preferDefaultTag", data: { name: "url", value: '"/route"' } },
          { messageId: "preferDefaultTag" },
          { messageId: "preferDefaultTag" },
          { messageId: "preferDefaultTag" },
          { messageId: "preferDefaultTag" }
        ]
      },
      {
        code: `class MyParameters extends core.StoreParameters { load() { this.x ??= null; return this; } }`,
        errors: [{ messageId: "preferDefaultTag" }]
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
      `/**
       * Custom modda
       * @WebdaModda
       */
      export class ModdaService extends Service {}`,
      `/** @WebdaModda */
      @CustomDecorator
      export class DecoratedModdaService extends Service {}`,
      {
        filename: "test/fixture.ts",
        code: `export class FixtureService extends Service {}`
      },
      `export abstract class BaseService extends Service {}`,
      `class InternalService extends Service {}`,
      `export class PlainUtility {}`
    ],
    invalid: [
      {
        code: `export class MyService extends Service {}`,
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

  const attributes = { __hash: ["Password"], __secretKey: ["AsyncAction"] };
  tester.run("no-critical-read", plugin.rules["no-critical-read"], {
    valid: [
      // The class that declares the attribute, through `this` or not
      {
        filename: "src/models/password.model.ts",
        options: [{ attributes }],
        code: `class Password {
          verify(other: Password) { return this.__hash === other.__hash; }
          copy(other: any) { const { __hash } = other; return (this as any).__hash ?? __hash; }
        }`
      },
      // A subclass, by the name of the class it extends, and any class through `this`
      {
        filename: "src/models/strong.model.ts",
        options: [{ attributes }],
        code: `class Strong extends Password { same(other: Strong) { return other.__hash === this.__hash; } }
        class Held { read() { const { __hash } = this; return __hash ?? this["__hash"]; } }`
      },
      // A write is not a read, and neither is the key of an object
      {
        filename: "src/services/jobs.service.ts",
        options: [{ attributes }],
        code: `action.__secretKey = getUuid(); delete action.__secretKey; const item = { __secretKey: secret };`
      },
      // Another attribute, a test, and a project without critical attribute
      { filename: "src/services/app.service.ts", options: [{ attributes }], code: `user.password.changedAt;` },
      // A name that is only known when the code runs
      {
        filename: "src/services/app.service.ts",
        options: [{ attributes }],
        code: `user.password[name]; const { [name]: value } = action;`
      },
      { filename: "src/services/app.service.spec.ts", options: [{ attributes }], code: `user.password.__hash;` },
      { filename: "src/services/app.service.ts", code: `user.password.__hash;` }
    ],
    invalid: [
      {
        filename: "src/services/app.service.ts",
        options: [{ attributes }],
        code: `const hash = user.password.__hash;`,
        errors: [
          {
            message:
              "__hash is a critical attribute of Password: use a method of Password, or disable this rule with a reason"
          }
        ]
      },
      {
        filename: "src/services/app.service.ts",
        options: [{ attributes }],
        code: `class AppService extends Service {
          read(user: any, action: any) {
            const { __secretKey, type } = action;
            return [(user.password as any)?.__hash, user.password["__hash"], __secretKey, type];
          }
        }`,
        errors: [{ messageId: "criticalRead" }, { messageId: "criticalRead" }, { messageId: "criticalRead" }]
      },
      // Read and written
      {
        filename: "src/services/app.service.ts",
        options: [{ attributes }],
        code: `action.__secretKey += "x"; function leak({ __hash }: any) { return __hash; }`,
        errors: [{ messageId: "criticalRead" }, { messageId: "criticalRead" }]
      }
    ]
  });

  it("no-critical-read reads the critical attributes of the project and of its dependencies", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "webda-critical-")));
    const write = (file: string, content: unknown) => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), JSON.stringify(content));
    };
    // One of its dependencies is not installed, and another one has a package.json that cannot be read
    write("package.json", {
      name: "app",
      dependencies: { "@test/auth": "1.0.0", plain: "1.0.0", missing: "1.0.0", broken: "1.0.0" }
    });
    write("node_modules/broken/webda.module.json", {
      critical: { __broken: ["Broken"], __list: "Broken", __names: [1] }
    });
    mkdirSync(join(root, "node_modules/broken"), { recursive: true });
    writeFileSync(join(root, "node_modules/broken/package.json"), "{");
    write("webda.module.json", { critical: { __apiKey: ["Account"] } });
    // A Webda module, which depends on another one
    write("node_modules/@test/auth/package.json", { name: "@test/auth", dependencies: { "@test/core": "1.0.0" } });
    write("node_modules/@test/auth/webda.module.json", { models: {} });
    write("node_modules/@test/core/package.json", { name: "@test/core", dependencies: { "@test/auth": "1.0.0" } });
    write("node_modules/@test/core/webda.module.json", {
      critical: { __hash: ["Password"], __apiKey: ["Client", "Account"] }
    });
    // Not a Webda module: not read
    write("node_modules/plain/package.json", { name: "plain", dependencies: { hidden: "1.0.0" } });
    write("node_modules/hidden/package.json", { name: "hidden" });
    write("node_modules/hidden/webda.module.json", { critical: { __hidden: ["Hidden"] } });
    try {
      const linter = new Linter({ cwd: root });
      const lint = (code: string, file: string) =>
        linter
          .verify(
            code,
            {
              files: ["**/*.ts"],
              languageOptions: { parser: tseslint.parser as any },
              plugins: { webda: plugin },
              rules: { "webda/no-critical-read": "error" }
            },
            join(root, file)
          )
          .map(({ message }) => message);
      expect(lint(`a.__apiKey; b.__hash; c.__hidden;`, "src/services/app.service.ts")).toEqual([
        "__apiKey is a critical attribute of Account and Client: use a method of Account or Client, or disable this rule with a reason",
        "__hash is a critical attribute of Password: use a method of Password, or disable this rule with a reason"
      ]);
      expect(
        lint(
          `// eslint-disable-next-line webda/no-critical-read -- moved as it is\nconst raw = a.__apiKey;`,
          "src/services/app.service.ts"
        )
      ).toEqual([]);
      // What a module records wrongly is left out
      expect(lint(`a.__broken; b.__list; c.__names;`, "src/services/app.service.ts")).toEqual([
        "__broken is a critical attribute of Broken: use a method of Broken, or disable this rule with a reason"
      ]);
      // A file that belongs to no package
      const nowhere = realpathSync(mkdtempSync(join(tmpdir(), "webda-nowhere-")));
      try {
        const messages = new Linter({ cwd: nowhere }).verify(
          `a.__apiKey;`,
          {
            files: ["**/*.ts"],
            languageOptions: { parser: tseslint.parser as any },
            plugins: { webda: plugin },
            rules: { "webda/no-critical-read": "error" }
          },
          join(nowhere, "a.ts")
        );
        expect(messages).toEqual([]);
      } finally {
        rmSync(nowhere, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefer-webda-error and prefer-use-log respect package runtime dependencies", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "webda-pkg-deps-")));
    const write = (file: string, content: string) => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    };
    write("standalone/package.json", JSON.stringify({ name: "@webda/standalone" }));
    write("standalone/src/index.ts", "throw new Error('x'); console.log('x');");
    write("workout/package.json", JSON.stringify({ name: "@webda/workout" }));
    write("workout/src/index.ts", "console.error('x');");
    write("broken/package.json", "{");
    write("broken/src/index.ts", "throw new Error('x');");
    write("core-dep/package.json", JSON.stringify({ name: "@webda/app", dependencies: { "@webda/core": "1.0.0" } }));
    write("core-dep/src/index.ts", "throw new Error('x'); console.log('x');");
    write("core-self/package.json", JSON.stringify({ name: "@webda/core" }));
    write("core-self/src/index.ts", "throw new Error('x'); console.log('x');");
    write("no-pkg/index.ts", "throw new Error('x');");
    try {
      const linter = new Linter({ cwd: root });
      const check = (rule: string, file: string, code: string) =>
        linter.verify(
          code,
          {
            files: ["**/*.ts"],
            languageOptions: { parser: tseslint.parser as any },
            plugins: { webda: plugin },
            rules: { [rule]: "warn" }
          },
          join(root, file)
        );
      expect(check("webda/prefer-webda-error", "standalone/src/index.ts", "throw new Error('x');")).toHaveLength(0);
      expect(check("webda/prefer-use-log", "standalone/src/index.ts", "console.log('x');")).toHaveLength(0);
      expect(check("webda/prefer-use-log", "workout/src/index.ts", "console.error('x');")).toHaveLength(0);
      expect(check("webda/prefer-webda-error", "broken/src/index.ts", "throw new Error('x');")).toHaveLength(1);
      expect(check("webda/prefer-webda-error", "core-dep/src/index.ts", "throw new Error('x');")).toHaveLength(1);
      expect(check("webda/prefer-use-log", "core-dep/src/index.ts", "console.log('x');")).toHaveLength(1);
      expect(check("webda/prefer-webda-error", "core-self/src/index.ts", "throw new Error('x');")).toHaveLength(1);
      expect(check("webda/prefer-use-log", "core-self/src/index.ts", "console.log('x');")).toHaveLength(1);
      // Cached second lookup hits manifestCache
      expect(check("webda/prefer-webda-error", "standalone/src/index.ts", "throw new Error('y');")).toHaveLength(0);
      // File with no ancestor package.json falls back to enabled
      expect(check("webda/prefer-webda-error", "no-pkg/index.ts", "throw new Error('x');")).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("utils handle edge cases gracefully", () => {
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
