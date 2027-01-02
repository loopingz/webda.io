import { WebdaError } from "@webda/core";
import { CloudEvent } from "cloudevents";
import { FilterImplementation } from "./abstract.js";
import { FilterBudget } from "./budget.js";
import type { Filter, ExactFilter, PrefixFilter, SuffixFilter } from "./types.js";

export type { ExactFilter, PrefixFilter, SuffixFilter } from "./types.js";

/**
 * Abstract class to read CloudEvent specified property
 */
export abstract class StringPropertyFilterImplementation<T extends Filter> extends FilterImplementation<T> {
  /**
   * Property to read event from
   */
  property: string;
  /**
   * Filter property to read from
   */
  filterProperty: string;
  /** Create a new StringPropertyFilterImplementation.
   * @param definition - the filter definition
   * @param filterProperty - the property name to filter on
   */
  constructor(definition: T, filterProperty: string) {
    super(definition);
    this.filterProperty = filterProperty;
    const properties = (definition as unknown as Record<string, Record<string, string>>)[filterProperty];
    if (!properties || typeof properties !== "object" || Object.keys(properties).length !== 1) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Filter only accept one property filtering");
    }
    this.property = Object.keys(properties).pop()!;
  }

  /**
   * @override
   */
  match(event: CloudEvent<unknown>): boolean {
    // The comparison is bounded by the length of the condition, so by the size of the definition
    FilterBudget.charge(1);
    const value = Object.prototype.hasOwnProperty.call(event, this.property) ? event[this.property] : undefined;
    if (!value || typeof value !== "string") {
      return false;
    }
    return this.matchString(
      value,
      (this.definition as unknown as Record<string, Record<string, string>>)[this.filterProperty][this.property]
    );
  }

  /**
   * Verify if value match the condition
   *
   * @param value from the CloudEvent
   * @param condition from the filter definition
   */
  abstract matchString(value: string, condition: string): boolean;
}

/**
 * Use of this MUST include exactly one nested property, where the key is the name of the
 * CloudEvents attribute to be matched, and its value is the String value to use in the comparison.
 * To evaluate to true the value of the matching CloudEvents attribute MUST start with the value
 * String specified (case sensitive).
 */
export class PrefixFilterImplementation extends StringPropertyFilterImplementation<PrefixFilter> {
  /** Create a new PrefixFilterImplementation.
   * @param definition - the prefix filter definition
   */
  constructor(definition: PrefixFilter) {
    super(definition, "prefix");
  }

  /**
   * @override
   */
  matchString(value: string, condition: string) {
    return value.startsWith(condition);
  }
}

/**
 * Use of this MUST include exactly one nested property, where the key is the name of the
 * CloudEvents attribute to be matched, and its value is the String value to use in the comparison.
 * To evaluate to true the value of the matching CloudEvents attribute MUST end with the value
 * String specified (case sensitive).
 */
export class SuffixFilterImplementation extends StringPropertyFilterImplementation<SuffixFilter> {
  /** Create a new SuffixFilterImplementation.
   * @param definition - the suffix filter definition
   */
  constructor(definition: SuffixFilter) {
    super(definition, "suffix");
  }

  /**
   * @override
   */
  matchString(value: string, condition: string) {
    return value.endsWith(condition);
  }
}

/**
 * Use of this MUST include exactly one nested property, where the key is the name of the CloudEvents
 * attribute to be matched, and its value is the String value to use in the comparison. To evaluate
 * to true the value of the matching CloudEvents attribute MUST exactly match the value String
 * specified (case sensitive).
 */
export class ExactFilterImplementation extends StringPropertyFilterImplementation<ExactFilter> {
  /** Create a new ExactFilterImplementation.
   * @param definition - the exact filter definition
   */
  constructor(definition: ExactFilter) {
    super(definition, "exact");
  }

  /**
   * @override
   */
  matchString(value: string, condition: string) {
    return value === condition;
  }
}
