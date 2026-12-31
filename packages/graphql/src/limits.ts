import { MAX_QUERY_LIMIT } from "@webda/core";
import * as WebdaQL from "@webda/ql";
import {
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLField,
  GraphQLError,
  type GraphQLNamedType,
  type GraphQLSchema,
  Kind,
  NoSchemaIntrospectionCustomRule,
  type SelectionSetNode,
  SchemaMetaFieldDef,
  TypeMetaFieldDef,
  getNamedType,
  getNullableType,
  isInterfaceType,
  isListType,
  isObjectType,
  parse,
  specifiedRules,
  validate
} from "graphql";

/**
 * What one GraphQL request may ask for. Every limit is checked before the request runs, the response size excepted
 */
export interface GraphQLLimits {
  /**
   * Size of the body of a request, in bytes: a larger one is answered 413 before it is parsed
   * @default 1048576
   */
  requestSize: number;
  /**
   * Size of the query text, in characters
   * @default 100000
   */
  querySize: number;
  /**
   * Nesting of the selection sets, fragments followed
   * @default 20
   */
  depth: number;
  /**
   * Number of fields selected, fragments expanded where they are spread
   * @default 1000
   */
  fields: number;
  /**
   * Number of aliased fields, fragments expanded where they are spread
   * @default 100
   */
  aliases: number;
  /**
   * Number of operations defined in one document
   * @default 10
   */
  operations: number;
  /**
   * Size of one `query` argument, in characters, whether it is written in the document or sent as a variable
   * @default 10000
   */
  filterSize: number;
  /**
   * Size of all the `query` arguments of a request, in characters: one used by several fields counts for each
   * @default 100000
   */
  filtersSize: number;
  /**
   * Estimated number of values in the response, all the operations of the document included: a field counts for one, plus one per 10 characters of its `query`, and what a list field selects counts once
   * per item of the list — the `LIMIT` of its query (1000 without one, and never more than
   * `maxOperationsPerRequest` for the query of a relation, which counts its results as operations), 10 for any other
   * list
   * @default 100000
   */
  cost: number;
  /**
   * Size of one response, or of one message of a subscription, in bytes
   * @default 10485760
   */
  responseSize: number;
  /**
   * Size of one message received on the WebSocket, in bytes
   * @default 1048576
   */
  messageSize: number;
  /**
   * Operations one WebSocket runs at the same time: its subscriptions, and its queries and mutations still running.
   * One more is refused with a `TOO_MANY_SUBSCRIPTIONS` error, and the socket stays open
   * @default 100
   */
  socketOperations: number;
  /**
   * Operations all the WebSockets of one user run at the same time, on one node. The sockets opened without user are
   * added up per address, see `addressOperations`
   * @default 1000
   */
  userOperations: number;
  /**
   * Operations all the WebSockets opened without user from one address run at the same time, on one node. The address
   * is the one the HTTP server resolves: behind a reverse proxy that is not declared as trusted, every client has the
   * address of the proxy
   * @default 1000
   */
  addressOperations: number;
  /**
   * WebSockets open at the same time on one node, whoever opened them. One more is refused with a `503` before it is
   * opened
   * @default 10000
   */
  sockets: number;
}

/** The limits of a service that configures none */
export const DEFAULT_LIMITS: GraphQLLimits = {
  requestSize: 1024 * 1024,
  querySize: 100_000,
  depth: 20,
  fields: 1000,
  aliases: 100,
  operations: 10,
  filterSize: 10_000,
  filtersSize: 100_000,
  cost: 100_000,
  responseSize: 10 * 1024 * 1024,
  messageSize: 1024 * 1024,
  socketOperations: 100,
  userOperations: 1000,
  addressOperations: 1000,
  sockets: 10_000
};

/** Items a list is assumed to hold when no query gives its page size */
export const ASSUMED_LIST_SIZE = 10;

/** Characters of a WebdaQL query that count for one value in the cost */
const QUERY_CHARACTERS_PER_VALUE = 10;

/** Name of the argument holding the WebdaQL query of a list field */
const QUERY_ARGUMENT = "query";

/**
 * The error of a request over one of the limits
 * @param message - what is over the limit
 * @param code - the error code
 * @returns the error
 */
export function limitError(message: string, code: string = "QUERY_TOO_COMPLEX"): GraphQLError {
  return new GraphQLError(message, { extensions: { code } });
}

/** What a selection set asks for */
type Selected = { fields: number; aliases: number; depth: number };

/**
 * Measure a selection set, fragments expanded where they are spread
 * @param set - the selection set
 * @param fragments - the fragments of the document, by name
 * @param measured - the fragments already measured (a fragment being measured counts for nothing: a cycle is
 * refused by the validation)
 * @returns its fields, aliased fields and depth
 */
function measureSelection(
  set: SelectionSetNode | undefined,
  fragments: Map<string, FragmentDefinitionNode>,
  measured: Map<string, Selected>
): Selected {
  const total: Selected = { fields: 0, aliases: 0, depth: 0 };
  for (const selection of set?.selections ?? []) {
    let inner: Selected;
    let own = 0;
    if (selection.kind === Kind.FIELD) {
      own = 1;
      total.aliases += selection.alias ? 1 : 0;
      inner = measureSelection(selection.selectionSet, fragments, measured);
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      inner = measureSelection(selection.selectionSet, fragments, measured);
    } else {
      const name = selection.name.value;
      if (!measured.has(name)) {
        measured.set(name, { fields: 0, aliases: 0, depth: 0 });
        measured.set(name, measureSelection(fragments.get(name)?.selectionSet, fragments, measured));
      }
      inner = measured.get(name)!;
    }
    total.fields += own + inner.fields;
    total.aliases += inner.aliases;
    total.depth = Math.max(total.depth, own + inner.depth);
  }
  return total;
}

/**
 * Check a parsed document against the limits that need neither the schema nor the variables: operations, fields,
 * aliases and depth. Run before the validation, whose cost grows with the same numbers
 * @param document - the parsed document
 * @param limits - the limits
 * @returns the errors, empty when the document is within the limits
 */
export function documentLimitErrors(document: DocumentNode, limits: GraphQLLimits): GraphQLError[] {
  const fragments = new Map<string, FragmentDefinitionNode>();
  const operations: SelectionSetNode[] = [];
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) fragments.set(definition.name.value, definition);
    else if (definition.kind === Kind.OPERATION_DEFINITION) operations.push(definition.selectionSet);
  }
  if (operations.length > limits.operations) {
    return [limitError(`The document defines ${operations.length} operations: the limit is ${limits.operations}`)];
  }
  const total: Selected = { fields: 0, aliases: 0, depth: 0 };
  try {
    const measured = new Map<string, Selected>();
    // A fragment no operation spreads is still validated: it counts as written
    for (const set of [...operations, ...[...fragments.values()].map(f => f.selectionSet)]) {
      const selected = measureSelection(set, fragments, measured);
      total.fields += selected.fields;
      total.aliases += selected.aliases;
      total.depth = Math.max(total.depth, selected.depth);
    }
  } catch {
    // The walk only fails on a document nested beyond what the call stack holds
    total.depth = Infinity;
  }
  const errors: GraphQLError[] = [];
  if (total.depth > limits.depth) {
    errors.push(limitError(`The query is nested deeper than the limit of ${limits.depth}`));
  }
  if (total.fields > limits.fields) {
    errors.push(limitError(`The query selects more fields than the limit of ${limits.fields}`));
  }
  if (total.aliases > limits.aliases) {
    errors.push(limitError(`The query uses more aliases than the limit of ${limits.aliases}`));
  }
  return errors;
}

/**
 * The definition of a selected field
 * @param schema - the schema
 * @param parent - the type the field is selected on
 * @param name - the field name
 * @returns the field definition, undefined when the type has no such field
 */
function fieldDefinition(
  schema: GraphQLSchema,
  parent: GraphQLNamedType | null | undefined,
  name: string
): GraphQLField<unknown, unknown> | undefined {
  if (parent === schema.getQueryType()) {
    if (name === SchemaMetaFieldDef.name) return SchemaMetaFieldDef;
    if (name === TypeMetaFieldDef.name) return TypeMetaFieldDef;
  }
  return isObjectType(parent) || isInterfaceType(parent) ? parent.getFields()[name] : undefined;
}

/**
 * The query of a field taking a WebdaQL query, as the request gives it
 * @param field - the selected field
 * @param definition - its definition
 * @param context - the variables of the request, and their defaults
 * @returns the query, undefined for a field that takes none, null when it cannot be known yet
 * @throws GraphQLError when it is longer than the limit, or the ones read so far are together
 */
function fieldQuery(
  field: FieldNode,
  definition: GraphQLField<unknown, unknown>,
  context: CostContext
): string | null | undefined {
  if (!definition.args.some(arg => arg.name === QUERY_ARGUMENT)) return undefined;
  const value = field.arguments?.find(arg => arg.name.value === QUERY_ARGUMENT)?.value;
  // A validated argument is a string, a variable, null or absent
  let query: unknown = value?.kind === Kind.STRING ? value.value : "";
  if (value?.kind === Kind.VARIABLE) {
    const sent = context.variables[value.name.value];
    query = sent === undefined ? context.defaults.get(value.name.value) : sent;
  }
  if (typeof query !== "string") return null;
  if (query.length > context.filterSize) {
    throw limitError(`A \`${QUERY_ARGUMENT}\` argument is longer than the limit of ${context.filterSize} characters`);
  }
  context.filterCharacters += query.length;
  if (context.filterCharacters > context.filtersSize) {
    throw limitError(
      `The \`${QUERY_ARGUMENT}\` arguments are longer than the limit of ${context.filtersSize} characters in total`
    );
  }
  return query;
}

/**
 * The page size of a WebdaQL query: its `LIMIT`, the largest page when it cannot be read
 * @param query - the query, null when it is not known
 * @param pages - the page sizes already read, by query
 * @returns the page size
 * @throws GraphQLError when it overflows the call stack
 */
function pageSize(query: string | null, pages: Map<string, number>): number {
  if (query === null) return MAX_QUERY_LIMIT;
  let page = pages.get(query);
  if (page === undefined) {
    try {
      page = Math.min(new WebdaQL.QueryValidator(query).getLimit(), MAX_QUERY_LIMIT);
    } catch (err) {
      if (err instanceof RangeError) throw limitError(`A \`${QUERY_ARGUMENT}\` argument is nested too deep`);
      page = MAX_QUERY_LIMIT;
    }
    pages.set(query, page);
  }
  return page;
}

/**
 * Tell whether a type is one the operations start from
 * @param schema - the schema
 * @param type - the type
 * @returns true for the query, mutation and subscription types
 */
function isRoot(schema: GraphQLSchema, type: GraphQLNamedType | null | undefined): boolean {
  return type === schema.getQueryType() || type === schema.getMutationType() || type === schema.getSubscriptionType();
}

/** What the cost of a selection is computed with */
type CostContext = {
  schema: GraphQLSchema;
  fragments: Map<string, FragmentDefinitionNode>;
  variables: Record<string, unknown>;
  /** The default values of the variables of the operation */
  defaults: Map<string, unknown>;
  /** The most characters of a `query` argument */
  filterSize: number;
  /** The most characters of all the `query` arguments */
  filtersSize: number;
  /** Characters of the `query` arguments read so far */
  filterCharacters: number;
  /** The most objects the query of a relation returns */
  relationPage: number;
  /** Page sizes already read, by query: each distinct query is parsed once */
  pages: Map<string, number>;
  /** Fragments being followed: a cycle counts for nothing, the validation refuses it */
  following: Set<string>;
  /** The estimate stops once the cost, or the selections walked, are over it */
  budget: number;
  /** Cost of the request so far */
  cost: number;
  /** Selections walked so far */
  walked: number;
};

/**
 * Add what a selection set returns to the cost, until the budget is spent
 * @param set - the selection set
 * @param parent - the type it selects on
 * @param page - the page size given by the query of the enclosing field, if any
 * @param times - how many times the selection set is returned
 * @param context - the request, and the cost so far
 */
function addSelectionCost(
  set: SelectionSetNode,
  parent: GraphQLNamedType | null | undefined,
  page: number | undefined,
  times: number,
  context: CostContext
): void {
  for (const selection of set.selections) {
    if (++context.walked > context.budget || context.cost > context.budget) return;
    if (selection.kind === Kind.FIELD) {
      context.cost += times;
      const definition = fieldDefinition(context.schema, parent, selection.name.value);
      if (!definition || !selection.selectionSet) continue;
      const query = fieldQuery(selection, definition, context);
      let inner: number | undefined;
      if (query !== undefined) {
        // Reading a query takes a time that grows with its length, for the estimate and for the resolver
        context.cost += times * Math.floor((query?.length ?? 0) / QUERY_CHARACTERS_PER_VALUE);
        if (context.cost > context.budget) return;
        inner = pageSize(query, context.pages);
        if (!isRoot(context.schema, parent)) inner = Math.min(inner, context.relationPage);
      }
      const items = isListType(getNullableType(definition.type)) ? (page ?? ASSUMED_LIST_SIZE) : 1;
      addSelectionCost(selection.selectionSet, getNamedType(definition.type), inner, times * items, context);
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      const type = selection.typeCondition ? context.schema.getType(selection.typeCondition.name.value) : parent;
      addSelectionCost(selection.selectionSet, type, page, times, context);
    } else {
      const name = selection.name.value;
      const fragment = context.fragments.get(name);
      if (!fragment || context.following.has(name)) continue;
      context.following.add(name);
      const type = context.schema.getType(fragment.typeCondition.name.value);
      addSelectionCost(fragment.selectionSet, type, page, times, context);
      context.following.delete(name);
    }
  }
}

/**
 * Estimate how many values the response of a validated document holds, all its operations included: one
 * budget for the request, whatever it is split into
 * @param schema - the schema
 * @param document - the validated document
 * @param variables - the variables of the request, as received
 * @param options - what bounds the estimate
 * @param options.relationPage - the most objects the query of a relation returns
 * @param options.budget - the estimate stops above it
 * @param options.filterSize - the most characters of a `query` argument
 * @param options.filtersSize - the most characters of all of them
 * @returns the estimate, Infinity when it takes more work than the budget
 * @throws GraphQLError when a `query` argument is longer than the limit
 */
export function estimateCost(
  schema: GraphQLSchema,
  document: DocumentNode,
  variables?: unknown,
  options: { relationPage?: number; budget?: number; filterSize?: number; filtersSize?: number } = {}
): number {
  const context: CostContext = {
    schema,
    relationPage: options.relationPage ?? MAX_QUERY_LIMIT,
    budget: options.budget ?? Infinity,
    filterSize: options.filterSize ?? DEFAULT_LIMITS.filterSize,
    filtersSize: options.filtersSize ?? DEFAULT_LIMITS.filtersSize,
    filterCharacters: 0,
    fragments: new Map(),
    variables: variables && typeof variables === "object" ? (variables as Record<string, unknown>) : {},
    defaults: new Map(),
    pages: new Map(),
    following: new Set(),
    cost: 0,
    walked: 0
  };
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) context.fragments.set(definition.name.value, definition);
  }
  for (const definition of document.definitions) {
    if (definition.kind !== Kind.OPERATION_DEFINITION) continue;
    context.defaults.clear();
    for (const { variable, defaultValue } of definition.variableDefinitions ?? []) {
      if (defaultValue?.kind === Kind.STRING) context.defaults.set(variable.name.value, defaultValue.value);
    }
    addSelectionCost(definition.selectionSet, schema.getRootType(definition.operation), undefined, 1, context);
    if (context.walked > context.budget) return Infinity;
    if (context.cost > context.budget) break;
  }
  return context.cost;
}

/**
 * Tell whether a value serializes to more than a number of bytes, without serializing it: the walk stops as soon
 * as the size is passed
 * @param value - the value, as `JSON.stringify` would receive it
 * @param max - the size, in bytes
 * @returns true when its JSON is larger
 */
export function exceedsSize(value: unknown, max: number): boolean {
  let size = 0;
  const walk = (item: unknown): boolean => {
    if (typeof item === "string") {
      size += Buffer.byteLength(item) + 2;
    } else if (item === null || typeof item !== "object") {
      size += String(item).length;
    } else if (typeof (item as { toJSON?: unknown }).toJSON === "function") {
      return walk((item as { toJSON: () => unknown }).toJSON());
    } else if (Array.isArray(item)) {
      size += 2;
      for (const entry of item) {
        size += 1;
        if (walk(entry)) return true;
      }
    } else {
      size += 2;
      for (const key in item) {
        size += Buffer.byteLength(key) + 4;
        if (walk((item as Record<string, unknown>)[key])) return true;
      }
    }
    return size > max;
  };
  return walk(value);
}

/** A GraphQL request as a transport received it */
export type GraphQLRequest = { query?: unknown; variables?: unknown; operationName?: unknown };

/** A request that passed every check: what the execution takes, the context excepted */
export type PreparedRequest = {
  schema: GraphQLSchema;
  document: DocumentNode;
  operationName?: string;
  variableValues?: Record<string, unknown>;
  hideSuggestions: boolean;
};

/**
 * Parse and validate a request, refusing it before anything runs when it is over a limit: the size of its text, then
 * its operations, fields, aliases and depth, then the rules of GraphQL, then its estimated cost
 * @param schema - the schema
 * @param request - the request
 * @param options - the limits, and whether the schema may be introspected
 * @param options.limits - the limits
 * @param options.introspection - false refuses introspection and keeps the schema names out of the errors
 * @param options.relationPage - the most objects the query of a relation returns
 * @returns the errors of a refused request, or what to execute
 */
export function prepareRequest(
  schema: GraphQLSchema,
  request: GraphQLRequest,
  options: { limits: GraphQLLimits; introspection: boolean; relationPage?: number }
): GraphQLError[] | PreparedRequest {
  const { limits, introspection } = options;
  const { query } = request;
  if (typeof query !== "string") {
    return [new GraphQLError("Missing query")];
  }
  if (query.length > limits.querySize) {
    return [limitError(`The query is longer than the limit of ${limits.querySize} characters`)];
  }
  // A check throws a GraphQL error, or overflows the call stack on a document nested too deep
  const refusal = (err: unknown) => [
    err instanceof GraphQLError ? err : limitError(`The query is nested deeper than the limit of ${limits.depth}`)
  ];
  let document: DocumentNode;
  try {
    document = parse(query);
  } catch (err) {
    return refusal(err);
  }
  const over = documentLimitErrors(document, limits);
  if (over.length) return over;
  let cost: number;
  try {
    const invalid = validate(
      schema,
      document,
      introspection ? specifiedRules : [...specifiedRules, NoSchemaIntrospectionCustomRule],
      { hideSuggestions: !introspection }
    );
    if (invalid.length) return [...invalid];
    const { relationPage } = options;
    const { cost: budget, filterSize, filtersSize } = limits;
    cost = estimateCost(schema, document, request.variables, { relationPage, budget, filterSize, filtersSize });
  } catch (err) {
    return refusal(err);
  }
  if (cost > limits.cost) {
    return [limitError(`The query may return more values than the limit of ${limits.cost}: lower its LIMIT clauses`)];
  }
  return {
    schema,
    document,
    operationName: typeof request.operationName === "string" ? request.operationName : undefined,
    variableValues: (request.variables as Record<string, unknown>) ?? undefined,
    hideSuggestions: !introspection
  };
}
