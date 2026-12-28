import { Service } from "./service.js";
import { ServiceParameters } from "./serviceparameters.js";
import { OperationDefinition } from "../core/icore.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import type { OperationRule } from "../core/operationrules.js";
import { operationPatternMatches } from "./featureflags.js";

export { operationPatternMatches };

/**
 * Return a list of exposed operations as operation rules: an exclusion must name an operation, an inclusion only opens
 * what it names, maybe registered later
 * @param name - what to call the list in the messages
 * @param patterns - e.g. `["*", "!User.Delete"]`
 * @param serves - whether an operation is served with this list
 * @returns the rules
 */
export function getExposureRules(
  name: string,
  patterns: string[],
  serves: (operationId: string) => boolean = createOperationFilter(patterns)
): OperationRule[] {
  const matches = operationPatternMatches;
  return [
    { name, patterns: patterns.filter(p => !p.startsWith("!")), matches, optional: true },
    {
      name: `${name} (exclusion)`,
      patterns: patterns.filter(p => p.startsWith("!")).map(p => p.substring(1)),
      matches,
      // An operation included by its id is served on purpose
      serves: id => serves(id) && !patterns.includes(id)
    }
  ];
}

/**
 * Build an operation filter from transport patterns: `!` entries exclude, the others include (all when only exclusions, none when empty)
 * @param patterns - e.g. `["*", "!User.Delete"]`
 * @returns the filter
 */
export function createOperationFilter(patterns: string[] = ["*"]): (operationId: string) => boolean {
  const excluded = patterns.filter(p => p.startsWith("!")).map(p => p.substring(1));
  const included = patterns.filter(p => !p.startsWith("!"));
  // An empty list exposes nothing; a list of exclusions only means "everything but those"
  const includes = patterns.length > 0 && included.length === 0 ? ["*"] : included;
  return operationId =>
    !excluded.some(p => operationPatternMatches(operationId, p)) &&
    includes.some(p => operationPatternMatches(operationId, p));
}

/**
 * Parameters for transports that selectively expose operations based on include/exclude patterns
 */
export class OperationsTransportParameters extends ServiceParameters {
  /**
   * List of operations to include/exclude
   * Supports wildcards and negation: ["*", "!User.Delete"]
   * @default ["*"]
   */
  operations?: string[];

  /**
   * Load parameters and default the list
   * @param params - the service parameters
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load(params);
    this.operations ??= ["*"];
    return this;
  }

  /**
   * Check if an operation is included by this transport
   * @param operationId - the operation identifier
   * @returns true if the operation is included
   */
  isIncluded(operationId: string): boolean {
    return createOperationFilter(this.operations)(operationId);
  }
}

/**
 * Abstract base class for transports that expose operations via a specific protocol (REST, GraphQL, gRPC, etc.).
 * Reads from the operation registry during init() and calls exposeOperation() for each visible operation.
 */
export abstract class OperationsTransport<
  T extends OperationsTransportParameters = OperationsTransportParameters
> extends Service<T> {
  /**
   * Get all registered operations, filtered by this transport's include/exclude config
   * @returns filtered map of operation id to definition
   */
  getOperations(): Record<string, OperationDefinition> {
    const all = useInstanceStorage().operations;
    const filtered: Record<string, OperationDefinition> = {};
    for (const [id, op] of Object.entries(all)) {
      if (this.parameters.isIncluded(id)) {
        filtered[id] = op;
      }
    }
    return filtered;
  }

  /**
   * @override
   */
  getOperationRules(): OperationRule[] {
    return getExposureRules(`The operations of ${this.getName()}`, this.parameters.operations);
  }

  /**
   * The operations are exposed when the transport starts
   * @override
   */
  getStartParameters(): string[] {
    return [...super.getStartParameters(), "operations"];
  }

  /**
   * Initialize the transport by exposing all non-hidden operations
   * @returns this for chaining
   */
  async init(): Promise<this> {
    await super.init();
    this.initTransport();
    return this;
  }

  /**
   * Walk the filtered operations and call exposeOperation for each non-hidden one
   */
  protected initTransport(): void {
    for (const [id, op] of Object.entries(this.getOperations())) {
      if (op.hidden) continue;
      this.exposeOperation(id, op);
    }
  }

  /**
   * Expose a single operation via the transport's protocol
   * @param operationId - the operation identifier
   * @param definition - the operation definition
   */
  abstract exposeOperation(operationId: string, definition: OperationDefinition): void;
}
