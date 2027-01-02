import {
  Bean,
  InstanceCache,
  Operation,
  RestParameters,
  Service,
  ServiceName,
  ServiceParameters,
  useApplication,
  useLog,
  useRepository
} from "@webda/core";
import { User } from "../models/User.model.js";
import { UserFollow } from "../models/UserFollow.model.js";
import { getCompletions, fieldsFromSchema, type CompletionField, type CompletionResult } from "@webda/ql";

/**
 * Parameters for the TestBean service
 */
export class TestBeanParameters extends ServiceParameters {
  /**
   * Service
   */
  service: ServiceName;
}

/**
 * Sample bean exposing demo operations
 */
@Bean
export class TestBean<T extends TestBeanParameters = TestBeanParameters> extends Service<T> {
  /**
   * Get the application package name, cached per instance
   * @returns the package name
   */
  @InstanceCache
  getVersion(): string {
    return useApplication().getPackageDescription().name;
  }

  /**
   * Get the version of the application
   * @returns version of the application
   */
  @Operation<RestParameters>({
    id: "Version.Get",
    rest: { method: "get", path: "/version" },
    description: "Get the version of the application"
  })
  async version(): Promise<string> {
    return this.getVersion();
  }

  /**
   * Demo operation that logs the counter
   * @param counter value to log and convert
   * @returns the counter in hexadecimal
   */
  @Operation
  async testOperation(counter: number): Promise<string> {
    useLog("INFO", `Test operation called with counter: ${counter}`);
    return counter.toString(16);
  }

  /**
   * Log what the type system infers for primary keys, relations and queries
   * @returns a success marker
   */
  @Operation
  async demonstrateTypeSafety(): Promise<{ ok: true }> {
    useLog("INFO", "🔒 Type Safety Features:\n");

    // 1. Single primary key returns string. MemoryRepository.get throws when the
    // row is missing, so catch it — this runs as a demo against arbitrary state.
    try {
      const user = await User.ref("user-alice").get();
      if (user) {
        const userPk = user.getPrimaryKey();
        useLog("INFO", "1. Single Primary Key:");
        useLog("INFO", `   user.getPrimaryKey() returns: string`);
        useLog("INFO", `   Value: "${userPk}"`);
        useLog("INFO", `   Type: ${typeof userPk}\n`);
      }
    } catch {
      useLog("INFO", "1. Single Primary Key: (user 'user-alice' not present — skipping sample)");
    }

    // 2. Composite primary key returns object
    try {
      const userFollow = await UserFollow.ref({
        follower: "user-alice",
        following: "user-bob"
      }).get();
      if (userFollow) {
        const followPk = userFollow.getPrimaryKey();
        useLog("INFO", "2. Composite Primary Key:");
        useLog("INFO", `   userFollow.getPrimaryKey() returns: Pick<UserFollow, "follower" | "following">`);
        useLog("INFO", `   follower: "${followPk.follower}"`);
        useLog("INFO", `   following: "${followPk.following}"`);
        useLog("INFO", `   toString(): "${followPk.toString()}"\n`);
      }
    } catch {
      useLog("INFO", "2. Composite Primary Key: (userFollow not present — skipping sample)");
    }

    // 3. Relations are fully typed
    useLog("INFO", "3. Type-Safe Relations:");
    useLog("INFO", `   user.posts.get() returns: Promise<Post[]>`);
    useLog("INFO", `   post.author.get() returns: Promise<User | undefined>`);
    useLog("INFO", `   post.tags.get() returns: Promise<Tag[]>`);
    useLog("INFO", `   ✅ Full IDE autocomplete and compile-time checking!\n`);

    // 4. Query results are typed
    useLog("INFO", "4. Type-Safe Queries:");
    useLog("INFO", `   User.query("") returns: Promise<{ results: User[]; continuationToken?: string }>`);
    useLog("INFO", `   ✅ Results are properly typed User instances\n`);

    useLog("INFO", "💡 All of this type safety happens at compile time with zero runtime overhead!");
    return { ok: true };
  }

  /**
   * Get WebdaQL code completion suggestions for a given query and caret offset
   * @param query WebdaQL query being typed
   * @param caret caret offset in the query, defaults to its end
   * @param model model identifier whose fields are suggested
   * @returns the completion suggestions
   */
  @Operation<RestParameters>({
    id: "QL.Complete",
    rest: { method: "post", path: "/ql/complete" },
    description: "Get WebdaQL code completion suggestions"
  })
  async completeQL(query: string = "", caret?: number, model: string = "WebdaSample/Post"): Promise<CompletionResult> {
    const app = useApplication();
    let fields: CompletionField[] = [];
    try {
      const modelClass = app.getModel(model);
      if (modelClass) {
        try {
          fields = useRepository(modelClass).getCompletionFields();
        } catch {
          // Fallback to schema reflection
        }
        if (fields.length === 0) {
          const schemas = modelClass.Metadata?.Schemas;
          const schema = schemas?.Stored || schemas?.Output || schemas?.Input;
          if (schema) {
            fields = fieldsFromSchema(schema);
          }
        }
      }
    } catch {
      // Model not found
    }
    const offset = typeof caret === "number" ? caret : query.length;
    return getCompletions(query, offset, { fields, filterOnly: true });
  }
}
