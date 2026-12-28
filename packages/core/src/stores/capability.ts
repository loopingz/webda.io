/**
 * Capability of the stores: their commands (`webda migrate`) only run on the configured instances
 */
export const STORE_CAPABILITY = "store";

/**
 * A store running the composable `migrate` command
 *
 * The CLI never adds an unconfigured store to run a command. The classes extending a store inherit the capability,
 * while the compiler reads the `@Command("migrate")` from the methods of the class itself.
 *
 * @WebdaCapability store
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface MigratableStore {}
