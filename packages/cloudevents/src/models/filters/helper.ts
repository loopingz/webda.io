import { WebdaError } from "@webda/core";
import { CloudEvent } from "cloudevents";
import { FilterImplementation } from "./abstract.js";
import { FilterBudget } from "./budget.js";
import type { AllFilter, AnyFilter, Filter } from "./types.js";
import { SqlFilterImplementation } from "./sql.js";
import { ExactFilterImplementation, PrefixFilterImplementation, SuffixFilterImplementation } from "./string.js";

/**
 * Filter implementation constructor interface
 */
interface FilterImplementationConstructor {
  new (definition: any, depth?: number): FilterImplementation<Filter>;
}

/**
 * Levels of `all` and `any` a filter nests at most
 */
const MAX_FILTER_DEPTH = 8;
/**
 * Filters an `all` or `any` holds at most
 */
const MAX_FILTER_COUNT = 100;
/**
 * Filters a definition holds at most, the nested ones included
 */
const MAX_FILTER_TOTAL = 1000;
/**
 * Characters of the names and values of a definition at most: what bounds the time to build it
 */
const MAX_FILTER_SIZE = 16384;
/**
 * The definition being built: the levels of `FiltersHelper.get` in progress and the filters counted
 */
const building = { levels: 0, filters: 0 };

/**
 * Serialize a filter definition, without reading more of it than what is accepted
 *
 * @param definition - the filters
 * @returns its JSON
 * @throws Error when the definition is too large
 */
export function serializeFilters(definition: unknown): string {
  let size = 0;
  return JSON.stringify(definition, (key, value) => {
    size += key.length + (typeof value === "string" ? value.length : 1);
    if (size > MAX_FILTER_SIZE) {
      throw new WebdaError.CodeError(
        "CLOUDEVENTS_ERROR",
        `A filter definition holds at most ${MAX_FILTER_SIZE} characters`
      );
    }
    return value;
  });
}

/**
 * Build the filters nested in an `all` or `any`
 *
 * @param filters - the nested definitions
 * @param depth - nesting level of the filter holding them
 * @returns their implementations
 * @throws Error when it is not a list, holds too many filters or nests too deep
 */
function nested(filters: Filter[], depth: number): FilterImplementation<Filter>[] {
  if (!Array.isArray(filters) || filters.length > MAX_FILTER_COUNT) {
    throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", `A filter holds a list of at most ${MAX_FILTER_COUNT} filters`);
  }
  if (depth >= MAX_FILTER_DEPTH) {
    throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", `Filters nest at most ${MAX_FILTER_DEPTH} levels`);
  }
  return filters.map(f => FiltersHelper.get(f, depth + 1));
}

/**
 * Use of this MUST include a nested array of filter expressions, where all nested filter
 * expressions MUST evaluate to true in order for the all filter expression to be true.
 *
 * Note: there MUST be at least one filter expression in the array.
 */
export class AllFilterImplementation extends FilterImplementation<AllFilter> {
  /**
   * Filters
   */
  filters: FilterImplementation<Filter>[];
  /** Create a new AllFilterImplementation.
   * @param definition - the all-filter definition
   * @param depth - nesting level of the filter
   */
  constructor(definition: AllFilter, depth: number = 0) {
    super(definition);
    this.filters = nested(definition.all, depth);
  }
  /**
   * @override
   */
  match(event: CloudEvent<unknown>): boolean {
    return FilterBudget.match(this, () => this.filters.every(filter => filter.match(event)));
  }
}

/**
 * Use of this MUST include one nested array of filter expressions, where at least one nested
 * filter expressions MUST evaluate to true in order for the any filter expression to be true.
 *
 * Note: there MUST be at least one filter expression in the array.
 */
export class AnyFilterImplementation extends FilterImplementation<AnyFilter> {
  /**
   * Filters
   */
  filters: FilterImplementation<Filter>[];
  /** Create a new AnyFilterImplementation.
   * @param definition - the any-filter definition
   * @param depth - nesting level of the filter
   */
  constructor(definition: AnyFilter, depth: number = 0) {
    super(definition);
    this.filters = nested(definition.any, depth);
  }
  /**
   * @override
   */
  match(event: CloudEvent<unknown>): boolean {
    return FilterBudget.match(this, () => this.filters.some(filter => filter.match(event)));
  }
}

/**
 * Filter Implementation registry
 */
const FilterImplementations: { [key: string]: FilterImplementationConstructor } = {
  exact: ExactFilterImplementation,
  prefix: PrefixFilterImplementation,
  suffix: SuffixFilterImplementation,
  all: AllFilterImplementation,
  any: AnyFilterImplementation,
  sql: SqlFilterImplementation
};

/**
 * Retrieve an FilterImplementation object based on the
 * definition
 */
export class FiltersHelper {
  /**
   * Get the filter implementation
   * @param filter - the filter definition
   * @param depth - nesting level of the filter, for the ones inside `all` and `any`
   * @returns the resolved filter implementation
   * @throws Error when the type is unknown, or the definition is too large or holds too many filters
   */
  static get<T extends Filter>(filter: T, depth: number = 0): FilterImplementation<Filter> {
    const type = filter && typeof filter === "object" ? Object.keys(filter).pop() : undefined;
    if (type === undefined || !Object.prototype.hasOwnProperty.call(FilterImplementations, type)) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", `Unsupported filter type '${type}'`);
    }
    if (building.levels === 0) {
      serializeFilters(filter);
      building.filters = 0;
    }
    if (++building.filters > MAX_FILTER_TOTAL) {
      throw new WebdaError.CodeError(
        "CLOUDEVENTS_ERROR",
        `A filter definition holds at most ${MAX_FILTER_TOTAL} filters`
      );
    }
    building.levels++;
    try {
      const build = () => <FilterImplementation<T>>new FilterImplementations[type](filter, depth).optimize();
      // The constant parts of the expressions are evaluated here, in one budget for the definition
      return building.levels === 1 ? new FilterBudget().run(build) : build();
    } finally {
      building.levels--;
    }
  }

  /**
   * Register a custom filter implementation
   * @param name - the filter type name
   * @param clazz - the filter implementation class
   */
  register(name: string, clazz: FilterImplementationConstructor) {
    FilterImplementations[name] = clazz;
  }
}
