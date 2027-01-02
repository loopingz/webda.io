import {
  checkModelRestrictions,
  createOperationFilter,
  getServerOnlyAttributes,
  isInstanceRestricted,
  isModelRestricted,
  parseSubjectKey,
  refreshSessionRoles,
  useCore,
  useInstanceStorage,
  useModelMetadata,
  WebContext,
  WebdaError,
  type OperationDefinition
} from "@webda/core";
import type { ModelGraph } from "@webda/compiler";
import { EventIterator, MergedIterator } from "@webda/runtime";
import {
  FieldNode,
  GraphQLBoolean,
  GraphQLError,
  GraphQLFieldConfig,
  GraphQLFieldConfigArgumentMap,
  GraphQLFieldConfigMap,
  GraphQLInputObjectType,
  GraphQLInputType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLNullableInputType,
  GraphQLObjectType,
  GraphQLOutputType,
  GraphQLSchema,
  GraphQLString,
  GraphQLType,
  GraphQLUnionType,
  ThunkObjMap
} from "graphql";
import { JSONSchema7, JSONSchema7Definition, JSONSchema7TypeName } from "json-schema";
import { AnyScalarType } from "../types/any.js";
import { DateScalar } from "../types/date.js";
import { GraphQLLong } from "../types/long.js";
import { graphQLNames as buildGraphQLNames, restoreInputKeys, WEBDA_KEY } from "../names.js";
import { RAW_ARGS, sanitizeFieldArguments } from "../sanitize.js";
import { isInputAttribute, notFound, operationError } from "../mutations.js";
import { GRAPHQL_NAME, graphqlPlacement, operationTypeName, publicCopyAsync } from "../operations.js";
import { convertObjectFields, publicField } from "../public.js";
import { aggregateField, lastSegment, listenAs, QUERY_TOTAL, type QueryResultWithTotal, wholeSource } from "./types.js";

/**
 * Resolve a JSON Schema property by following $ref pointers
 * @param prop - JSON Schema property that may contain $ref
 * @param definitions - schema definitions map for resolving references
 * @returns the resolved JSON Schema (or a null type if unresolvable)
 */
export function getJsonSchemaDefinition(
  this: any,
  prop: JSONSchema7,
  definitions: Record<string, JSONSchema7Definition> = {}
): JSONSchema7 {
  if (prop?.type) {
    if (prop.type === "array" && typeof prop.items === "object" && !Array.isArray(prop.items) && prop.items.$ref) {
      prop.items = this.getJsonSchemaDefinition(prop.items, definitions);
    }
    return prop;
  }
  while (prop && prop.$ref) {
    prop = <JSONSchema7>definitions[decodeURIComponent(prop.$ref.replace("#/definitions/", ""))];
  }
  return prop || { type: "null" };
}

/**
 * One GraphQL type per name: reuse the type already generated for this name and shape
 * @param name - type name
 * @param shape - what makes two types of this name the same (kind and field names)
 * @param create - builds the type the first time
 * @returns the type
 * @throws Error when the name was generated for another shape
 */
export function namedType<T extends GraphQLType>(this: any, name: string, shape: string, create: () => T): T {
  this.namedTypes ??= new Map();
  const known = this.namedTypes.get(name);
  if (known) {
    if (known.shape !== shape) {
      throw new Error(
        `GraphQL type ${name} is generated for two different schemas (${known.shape} / ${shape}): give one of them another title`
      );
    }
    return known.type as T;
  }
  const type = create();
  this.namedTypes.set(name, { type, shape });
  return type;
}

/**
 * Reserve a type name for a type built later (its entry gets the type once built)
 * @param name - type name
 * @param shape - identity of the reserving type
 * @throws Error when the name is already taken by another shape
 */
export function reserveName(this: any, name: string, shape: string): void {
  this.namedTypes ??= new Map();
  const known = this.namedTypes.get(name);
  if (known && known.shape !== shape) {
    throw new Error(
      `GraphQL type ${name} is generated for two different schemas (${known.shape} / ${shape}): give one of them another title`
    );
  }
  this.namedTypes.set(name, known || { type: undefined, shape });
}

/**
 * Convert a JSON Schema to a GraphQL type definition
 * @param schema - JSON Schema to convert
 * @param defaultName - fallback name for anonymous types
 * @param input - if true, generate GraphQLInputObjectType instead of GraphQLObjectType
 * @returns object with the GraphQL type and optional description, or undefined for null types
 */
export function getGraphQLSchemaFromSchema(
  this: any,
  schema: JSONSchema7,
  defaultName: string,
  input?: boolean
): { type: GraphQLType; description?: string } | undefined {
  // `type: ["string", "null"]`: the nullable form of one type (GraphQL fields are nullable already)
  if (Array.isArray(schema?.type)) {
    const types = (schema.type as JSONSchema7TypeName[]).filter(t => t !== "null");
    if (types.length === 0) {
      return undefined;
    }
    if (types.length > 1) {
      return { type: AnyScalarType, description: schema.description };
    }
    return this.getGraphQLSchemaFromSchema({ ...schema, type: types[0] }, defaultName, input);
  }
  // A type the converter does not know maps to the Object scalar, like a missing type
  let type: GraphQLType = AnyScalarType;
  if (!schema || !schema.type) {
    type = AnyScalarType;
  } else if (schema.type === "string") {
    if (schema.format === "date-time") {
      type = DateScalar;
    } else {
      type = GraphQLString;
    }
  } else if (schema.type === "boolean") {
    type = GraphQLBoolean;
  } else if (schema.type === "array") {
    type = new GraphQLList(
      this.getGraphQLSchemaFromSchema(schema.items as JSONSchema7, schema.title || defaultName, input)?.type ||
        GraphQLString
    );
  } else if (schema.type === "integer" || schema.type === "number") {
    // Use long to handle 2^52
    type = GraphQLLong;
  } else if (schema.type === "null") {
    return undefined;
  } else if (schema.type === "object") {
    const fields: ThunkObjMap<any> = {};
    const properties = schema.properties;
    // Map does not fit well with graphql
    if (!properties) {
      return { type: AnyScalarType, description: "Map" };
    }
    // `@serverOnly` attributes are not in the schema, at any depth
    const names = this.graphQLNames(Object.keys(properties), schema.title || defaultName);
    for (const [i, field] of names) {
      const res = this.getGraphQLSchemaFromSchema(
        this.getJsonSchemaDefinition(<JSONSchema7>properties[i], schema.definitions),
        `${schema.title || defaultName}_${field}`,
        input
      );
      if (!res) continue;
      fields[field] = this.renamedField(res, i, field, input);
    }
    if (Object.keys(fields).length === 0) {
      this.log("DEBUG", "Return map for", defaultName, "because no fields");
      return { type: AnyScalarType, description: "Map" };
    }
    // A titled input type gets its own name: the output type of the same title already uses the title
    const name = schema.title ? (input ? `${schema.title}Input` : schema.title) : defaultName;
    type = this.namedType(
      name,
      `${input ? "input" : "output"}:${Object.keys(fields)
        .sort()
        .map(k => `${k}:${fields[k].type}`)
        .join(",")}`,
      () => (input ? new GraphQLInputObjectType({ fields, name }) : new GraphQLObjectType({ fields, name }))
    );
  }
  return { type, description: schema.description };
}

/**
 * GraphQL names of the properties of a type, see {@link graphQLNames}: a JSON key that is not a GraphQL name
 * (`available-balance`) is exposed as `availableBalance`, unless that name is taken (logged, left out)
 * @param keys - the property keys
 * @param type - the type holding them, for the log
 * @returns the GraphQL name of each key exposed
 */
export function graphQLNames(this: any, keys: string[], type: string): Map<string, string> {
  return buildGraphQLNames(keys, (key: string, name: string) =>
    // The real property (or the first key renamed so) keeps the name: this key stays REST only
    this.log("INFO", `Property '${key}' of ${type} is left out of GraphQL: its name '${name}' is already used`)
  );
}

/**
 * A field renamed from its JSON key reads that key (output), and carries it to be put back on inputs
 * ({@link restoreInputKeys})
 * @param config - the field config
 * @param key - the JSON key
 * @param name - the GraphQL name
 * @param input - an input type field
 * @returns the field config
 */
export function renamedField(this: any, config: any, key: string, name: string, input?: boolean): any {
  if (key === name) return config;
  return {
    ...config,
    extensions: { ...config.extensions, [WEBDA_KEY]: key },
    ...(input ? {} : { resolve: (source: any) => source?.[key] })
  };
}

/**
 * Get or create a GraphQL query result wrapper type with results array, continuationToken and total
 *
 * `total` is resolved only when selected: the count query runs only then. It is null when the model does not allow
 * a total (see `countModelWithPermissions`).
 * @param type - GraphQL object type to wrap in a query result
 * @returns GraphQL object type with results, continuationToken and total fields
 */
export function getGraphQLQueryResult(this: any, type: GraphQLObjectType): GraphQLObjectType {
  const name = `${type.name}QueryResult`;
  this.modelsMap[name] ??= new GraphQLObjectType({
    fields: {
      results: {
        type: new GraphQLList(type)
      },
      continuationToken: {
        type: GraphQLString
      },
      total: {
        type: this.getGraphQLQueryTotal(),
        description: "Total of the query, when the model allows it: with relation gte, the total is at least value",
        resolve: async (source: QueryResultWithTotal, _args, context: WebContext) => {
          const count = source?.[QUERY_TOTAL];
          if (!count) return null;
          this.countOperation(context);
          return (await count()) ?? null;
        }
      }
    },
    name
  });
  return this.modelsMap[name];
}

/**
 * Get or create the GraphQL type of a query total
 * @returns the `QueryTotal` type: `{ value: Int!, relation: String! }`
 */
export function getGraphQLQueryTotal(this: any): GraphQLObjectType {
  this.queryTotalType ??= new GraphQLObjectType({
    name: "QueryTotal",
    fields: {
      value: { type: new GraphQLNonNull(GraphQLInt) },
      relation: { type: new GraphQLNonNull(GraphQLString), description: "eq: exact total, gte: at least value" }
    }
  });
  return this.queryTotalType;
}

/**
 * Build GraphQL field definitions from a JSON Schema, enriching with relation resolvers from the model graph
 * @param schema - JSON Schema describing the model properties
 * @param defaultName - fallback name for generated types
 * @param webdaGraph - model relation graph (links, maps, queries, parent)
 * @param input - if true, generate input types (skip readonly fields, skip relation resolvers)
 * @param serverOnly - `@serverOnly` attributes of the model: they get no field, even as a relation of the graph
 * @returns map of field names to GraphQL field configs
 */
export function getGraphQLFieldsFromSchema(
  this: any,
  schema: JSONSchema7,
  defaultName: string,
  webdaGraph?: ModelGraph,
  input?: boolean,
  serverOnly: string[] = []
): any {
  const fields: GraphQLFieldConfigMap<any, any> = {};
  const skipFields: string[] = [];
  const attributeFilter =
    (skip = false) =>
    (info: { model: string; attribute: string }) => {
      if (serverOnly.includes(info.attribute)) {
        skipFields.push(info.attribute);
        return false;
      }
      // A relation read through the graph needs the operation it stands for: get, or query for a ModelRelated
      const exposed = this.isReachable(info.model, skip ? "query" : "get");
      if (!exposed && skip) {
        skipFields.push(info.attribute);
        this.log("INFO", `Skipping field ${info.attribute} as model ${info.model} is not exposed`);
      }
      return exposed;
    };
  if (webdaGraph && !input) {
    // In graphql parent should not be displayed
    const parent = webdaGraph.parent;
    // A parent that is not exposed stays the key its schema describes, like a link
    if (parent && !serverOnly.includes(parent.attribute) && this.isReachable(parent.model, "get")) {
      fields[parent.attribute] = {
        type: this.modelsMap[parent.model],
        resolve: async (source, _args, context) =>
          this.loadLinkedInstance(source[parent.attribute], this.app.getModel(parent.model), context)
      };
    }
    // Links should probably not be displayed
    (webdaGraph.links || []).filter(attributeFilter()).forEach(link => {
      if (link.type === "LINK") {
        fields[link.attribute] = {
          type: this.modelsMap[link.model],
          resolve: async (source, _, context) =>
            this.loadLinkedInstance(source[link.attribute], this.app.getModel(link.model), context)
        };
      } else {
        fields[link.attribute] = {
          type: new GraphQLList(this.modelsMap[link.model]),
          args: {
            filter: {
              type: GraphQLString
            }
          },
          // WebdaQL: parsed, its literals sanitized per attribute by parseFilter
          extensions: { [RAW_ARGS]: ["filter"] },
          resolve: async (source, args, context) => {
            const src = link.type === "LINKS_MAP" ? Object.values(source[link.attribute]) : source[link.attribute];
            const filter = await this.parseFilter(args.filter, this.app.getModel(link.model), context);
            return (
              await Promise.all(
                ((src || []) as (string | { uuid: string })[]).map(i =>
                  this.loadListedInstance(i, this.app.getModel(link.model), context, filter)
                )
              )
            ).filter(i => i !== null);
          }
        };
      }
    });
    for (const link of webdaGraph.polymorphicLinks ?? []) {
      if (serverOnly.includes(link.attribute)) continue;
      const targets = (link.models ?? Object.keys(this.modelsMap)).filter(id => this.isReachable(id, "get")).sort();
      const name = `${defaultName}_${link.attribute}`;
      const union = targets.length
        ? this.namedType(
            `${name}_Target`,
            `polymorphic targets ${targets.join(",")}`,
            () =>
              new GraphQLUnionType({
                name: `${name}_Target`,
                types: () => targets.map(id => this.modelsMap[id]),
                resolveType: object => {
                  const id = this.app.getModelId(object);
                  if (id && targets.includes(id)) return this.modelsMap[id].name;
                  // A repository may return a subclass of the stored reference's declared target.
                  const base = targets.find(id => object instanceof this.app.getModel(id));
                  return base ? this.modelsMap[base].name : undefined;
                }
              })
          )
        : undefined;
      const array = this.getJsonSchemaDefinition(
        schema.properties?.[link.attribute] as JSONSchema7,
        schema.definitions
      );
      const item = this.getJsonSchemaDefinition(array?.items as JSONSchema7, schema.definitions);
      const wrapper = this.namedType(
        `${name}_Reference`,
        `polymorphic reference ${defaultName}.${link.attribute}`,
        () =>
          new GraphQLObjectType({
            name: `${name}_Reference`,
            fields: () => ({
              ...this.getGraphQLFieldsFromSchema({ ...item, definitions: schema.definitions }, `${name}_Data`),
              model: { type: new GraphQLNonNull(GraphQLString) },
              key: { type: new GraphQLNonNull(AnyScalarType) },
              ...(union
                ? {
                    target: {
                      type: union,
                      resolve: async (reference, _args, context) => {
                        this.countOperation(context);
                        if (!targets.includes(reference.model))
                          throw operationError(new WebdaError.NotFound("Object not found"));
                        return this.readObject(this.app.getModel(reference.model), reference.key, context);
                      }
                    }
                  }
                : {})
            })
          })
      );
      fields[link.attribute] = {
        type: new GraphQLList(wrapper),
        resolve: source => {
          const value = source[link.attribute];
          return typeof value?.toJSON === "function" ? value.toJSON() : (value ?? []);
        }
      };
    }
    (webdaGraph.maps || []).filter(attributeFilter()).forEach(map => {
      fields[map.attribute] = {
        type: new GraphQLList(this.modelsMap[map.model]),
        args: {
          filter: {
            type: GraphQLString
          }
        },
        // WebdaQL: parsed, its literals sanitized per attribute by parseFilter
        extensions: { [RAW_ARGS]: ["filter"] },
        resolve: async (source, args, context) => {
          const modelDefinition = this.app.getModel(map.model);
          const filter = await this.parseFilter(args.filter, modelDefinition, context);
          return (
            await Promise.all(
              ((source[map.attribute] || []) as { uuid: string }[]).map(i =>
                this.loadListedInstance(i, modelDefinition, context, filter)
              )
            )
          ).filter(i => i !== null);
        }
      };
    });
    (webdaGraph.queries || []).filter(attributeFilter(true)).forEach(query => {
      fields[query.attribute] = {
        type: this.getGraphQLQueryResult(this.modelsMap[query.model]),
        args: {
          query: {
            type: GraphQLString
          }
        },
        // WebdaQL: parsed, its literals sanitized per attribute by the query
        extensions: { [RAW_ARGS]: ["query"] },
        resolve: async (source, args, context, info) => {
          this.countOperation(context);
          const res = await this.queryRelated(
            source[query.attribute],
            this.app.getModel(query.model),
            args.query || "",
            context,
            info
          );
          this.countOperation(context, res.results.length);
          return res;
        }
      };
    });
  }
  const relations = new Set(Object.keys(fields));
  // `@serverOnly` attributes are not in the schema: never part of an output or input type
  const properties = schema.properties ?? {};
  const names = this.graphQLNames(Object.keys(properties), defaultName);
  for (const [i, field] of names) {
    // Was initiated by the known graph; inputs never carry read-only or behavior attributes
    if (
      fields[field] ||
      skipFields.includes(i) ||
      (input && ((<JSONSchema7>properties[i]).readOnly || !isInputAttribute(i, webdaGraph)))
    ) {
      continue;
    }
    const prop: any = this.getGraphQLSchemaFromSchema(
      this.getJsonSchemaDefinition(<JSONSchema7>properties[i], schema.definitions),
      `${defaultName}_${field}`,
      input
    );
    if (!prop) {
      continue;
    }

    fields[field] = this.renamedField(prop, i, field, input);
  }
  if (!input) {
    for (const field of Object.keys(fields)) {
      fields[field] = publicField(fields[field], relations.has(field) ? field : undefined);
    }
  }
  return fields;
}

/**
 * Generate GraphQL schema
 */
export function generateSchema(this: any) {
  const rootFields: GraphQLFieldConfigMap<any, any> = {};
  const mutations: GraphQLFieldConfigMap<any, any> = {};
  const subscriptions: GraphQLFieldConfigMap<any, any> = {};
  const models = this.app.getModels();
  this.modelsMap = {};
  this.queryTotalType = undefined;
  this.namedTypes = new Map();
  this.operationPlacements = {};
  this.modelFields = {};
  checkModelRestrictions(Object.values(models));
  // First pass: reserve every exposed model name (and its Input) before any type is built, so a nested
  // titled type of the same name fails whatever the model order
  const exposed: { i: string; model: any; metadata: any; schema: any; name: string }[] = [];
  for (const i in models) {
    const model = models[i];
    const metadata = useModelMetadata(model);
    if (!metadata) continue;
    // Only expose the "final" version of each model — mirrors the REST
    // transport's behavior so that an app-specific override (e.g.
    // WebdaSample/User) shadows a framework-provided one (Webda/User)
    // instead of both being registered under the same GraphQL type name.
    if (!this.ownsItsName(metadata.Identifier)) continue;
    if (!this.parameters.isIncluded(metadata.Identifier)) continue;
    // Authentication state models (Ident, RefreshToken and subclasses) are internal unless explicitly listed
    if (!this.isExposable(model, metadata.Identifier)) continue;
    const schema = this.app.getSchema(i);
    if (!schema) continue;
    const name = (metadata.ShortName || lastSegment(i)).replace("/", "_");
    this.reserveName(name, `model ${i}`);
    this.reserveName(`${name}Input`, `model input ${i}`);
    exposed.push({ i, model, metadata, schema, name });
  }
  for (const { i, model, metadata, schema, name } of exposed) {
    this.log("INFO", "Add GraphQL type", name);
    const modelGraph = metadata.Relations;
    this.modelsMap[i] = new GraphQLObjectType({
      fields: () => this.getGraphQLFieldsFromSchema(schema, name, modelGraph, false, getServerOnlyAttributes(model)),
      name
    });
    const input = new GraphQLInputObjectType({
      fields: this.getGraphQLFieldsFromSchema(schema, name + "Input", modelGraph, true, getServerOnlyAttributes(model)),
      name: name + "Input"
    });
    // Fill the names reserved by the first pass
    this.namedTypes.set(name, { type: this.modelsMap[i], shape: `model ${i}` });
    this.namedTypes.set(`${name}Input`, { type: input, shape: `model input ${i}` });
    const actionsName = Object.keys(metadata.Actions);
    if (
      !actionsName.includes("create") &&
      this.findModelOperation(model, "modelCreate") &&
      this.isActionServed(model, "create")
    ) {
      mutations[`create${name}`] = {
        type: this.modelsMap[i],
        args: {
          [name]: { type: input }
        },
        // Sanitized with the modes of the model by the model operation
        extensions: { [RAW_ARGS]: [name] },
        resolve: async (_, args, context) => {
          this.log("INFO", "Create", name, context.getCurrentUserId());
          const data = restoreInputKeys(input, args[name]);
          return (await this.callModelOperation(model, "modelCreate", context, data))!.result;
        }
      };
    }
    const keyFields: string[] = metadata.PrimaryKey?.length ? metadata.PrimaryKey : ["uuid"];
    const uuidField = keyFields[0];
    // One argument per key field: a composite key is never read from a single joined string
    const keyArgs = Object.fromEntries(
      keyFields.map(field => [
        field,
        { type: keyFields.length > 1 ? new GraphQLNonNull(GraphQLString) : GraphQLString }
      ])
    );
    const keyOf = (args: Record<string, any>) =>
      keyFields.length > 1 ? Object.fromEntries(keyFields.map(field => [field, args[field]])) : args[uuidField];
    // An update or a delete takes the key as the query does, one argument per field (`slug`, or `post` and `tag`),
    // or as `uuid`, its canonical form whatever the model
    const namedKey = !keyFields.includes("uuid");
    const mutationKeyArgs = {
      uuid: { type: GraphQLString },
      ...(namedKey ? Object.fromEntries(keyFields.map(field => [field, { type: GraphQLString }])) : {})
    };
    const mutationKey = (args: Record<string, any>) => {
      if (!namedKey || args.uuid === undefined || args.uuid === null) return namedKey ? keyOf(args) : args.uuid;
      const given = keyFields.filter(field => args[field] !== undefined && args[field] !== null);
      const parsed: any = given.length ? parseSubjectKey(keyFields, args.uuid) : undefined;
      const key = keyFields.length > 1 ? parsed : { [uuidField]: parsed };
      if (given.some(field => key?.[field] !== args[field])) {
        throw new WebdaError.BadRequest("'uuid' and the key fields are not the same key");
      }
      return args.uuid;
    };
    if (
      !actionsName.includes("update") &&
      this.findModelOperation(model, "modelUpdate") &&
      this.isActionServed(model, "update")
    ) {
      mutations[`update${name}`] = {
        type: this.modelsMap[i],
        args: {
          [name]: { type: input },
          ...mutationKeyArgs
        },
        // Sanitized with the modes of the model by the model operation
        extensions: { [RAW_ARGS]: [name, ...Object.keys(mutationKeyArgs)] },
        resolve: async (_, args, context) => {
          const data = restoreInputKeys(input, args[name]);
          return (await this.callModelOperation(model, "modelUpdate", context, data, mutationKey(args)))!.result;
        }
      };
    }
    // check for actions
    if (
      !actionsName.includes("delete") &&
      this.findModelOperation(model, "modelDelete") &&
      this.isActionServed(model, "delete")
    ) {
      mutations[`delete${name}`] = {
        type: new GraphQLObjectType({ name: `delete${name}`, fields: { success: { type: GraphQLBoolean } } }),
        args: mutationKeyArgs,
        // Sanitized by the model operation, once the caller may call it
        extensions: { [RAW_ARGS]: Object.keys(mutationKeyArgs) },
        resolve: async (_, args, context) => {
          await this.callModelOperation(model, "modelDelete", context, undefined, mutationKey(args));
          return {
            success: true
          };
        }
      };
    }
    // The subscriptions of an object need the operation reading it, those of the collection the query
    const readable = this.isActionServed(model, "get");
    const queryable = this.isActionServed(model, "query");
    // Retrieval
    const plural = this.transformName(lastSegment(metadata.Plural));
    if (queryable) {
      rootFields[plural] = {
        type: this.getGraphQLQueryResult(this.modelsMap[i]),
        args: {
          query: {
            type: GraphQLString,
            defaultValue: ""
          }
        },
        // WebdaQL: parsed, its literals sanitized per attribute by the query
        extensions: { [RAW_ARGS]: ["query"] },
        resolve: async (_, args, context, info) => {
          this.countOperation(context);
          // Same permission filtering as the DomainService query operation
          return await this.queryModel(model, args.query || "", context, info);
        },
        subscribe: async (_source, args, context) => {
          this.log("DEBUG", "Subscription called on", args);
          return this.registerAsyncIteratorQuery(model, plural, args.query || "", context);
        }
      };
    }
    this.modelFields[i] = {
      type: name,
      ...(readable ? { get: this.transformName(lastSegment(i)) } : {}),
      key: uuidField,
      ...(queryable ? { query: plural } : {}),
      ...(mutations[`create${name}`] ? { create: `create${name}` } : {}),
      ...(mutations[`update${name}`] ? { update: `update${name}` } : {}),
      ...(mutations[`delete${name}`] ? { delete: `delete${name}` } : {})
    };
    if (readable) {
      /**
       * Subscription for a specific object
       */
      subscriptions[this.transformName(lastSegment(i))] = {
        type: this.modelsMap[i],
        args: keyArgs,
        // Sanitized by sanitizeKey
        extensions: { [RAW_ARGS]: keyFields },
        subscribe: async (_source, args, context) =>
          // The payload is keyed by the field name: the default resolver reads it from there
          this.registerAsyncIterator(model, keyOf(args), context, this.transformName(lastSegment(i)), true)
      };
    }
    const events = metadata.Events || [];
    const modelEvents: string[] = events;
    const instanceEvents: string[] = events;
    if (queryable && modelEvents.length) {
      const eventTypes: GraphQLFieldConfigMap<unknown, unknown> = {};
      modelEvents.forEach(e => {
        eventTypes[e] = {
          type: AnyScalarType
        };
      });
      eventTypes["latestEventTime"] = { type: GraphQLLong };
      /**
       * Subscription for all events on a class of objects
       */
      subscriptions[plural + "Events"] = {
        type: new GraphQLObjectType({ fields: eventTypes, name: plural + "Events" }),
        subscribe: async (_source, args, context, info) => {
          const subscribedEvents = this.getSubscribedEvents(info);
          this.log("DEBUG", "Subscription called on", model, args[uuidField], subscribedEvents);
          return this.registerAsyncEventIterator(model, null, subscribedEvents, context, plural + "Events");
        }
      };
    }
    if (readable && instanceEvents.length) {
      const eventTypes: GraphQLFieldConfigMap<unknown, unknown> = {};
      instanceEvents.forEach(e => {
        eventTypes[e] = { type: AnyScalarType };
      });
      eventTypes["latestEventTime"] = { type: GraphQLLong };
      /**
       * Subscription for event on a specific object
       */
      subscriptions[this.transformName(lastSegment(i)) + "Events"] = {
        type: new GraphQLObjectType({ fields: eventTypes, name: this.transformName(lastSegment(i)) + "Events2" }),
        args: keyArgs,
        // Sanitized by sanitizeKey
        extensions: { [RAW_ARGS]: keyFields },
        subscribe: async (_source, args, context, info) => {
          const subscribedEvents = this.getSubscribedEvents(info);
          return this.registerAsyncEventIterator(
            model,
            keyOf(args),
            subscribedEvents,
            context,
            this.transformName(lastSegment(i)) + "Events",
            true
          );
        }
      };
    }
    if (readable) {
      /**
       * Query for a specific object
       */
      rootFields[this.transformName(lastSegment(i))] = {
        type: this.modelsMap[i],
        args: keyArgs,
        // Sanitized by sanitizeKey
        extensions: { [RAW_ARGS]: keyFields },
        resolve: async (_source, args, context, _info) => {
          this.countOperation(context);
          return this.loadModelInstance(keyOf(args) || "", model, context, undefined, true);
        }
      };
    }
  }
  // Expose the current user under me
  if (this.parameters.exposeMe && !this.isExcluded("Auth.Me")) {
    const userGraph = this.app.completeNamespace(this.parameters.userModel);
    const model = this.app.getModel(this.parameters.userModel);
    const userMetadata = useModelMetadata(model);
    if (this.modelsMap[userGraph] && userMetadata && !isModelRestricted(model, "get")) {
      rootFields[this.transformName("Me")] = {
        type: this.modelsMap[userGraph],
        resolve: async (_, _args, context: WebContext) => {
          this.countOperation(context);
          const user = await context.getCurrentUser();
          // Without user there is nothing to read
          if (user) await this.authorizeMe(context);
          if (isInstanceRestricted(user, "get", model)) throw notFound();
          return user;
        }
      };
      // The subscriptions follow the operation reading the user
      if (this.isActionServed(model, "get")) {
        subscriptions["Me"] = {
          type: this.modelsMap[userGraph],
          subscribe: async (_source, _args, context) => {
            if (!context.getCurrentUserId()) {
              throw new GraphQLError("Permission denied", {
                extensions: {
                  code: "PERMISSION_DENIED"
                }
              });
            }
            const userModelDef = await this.getCurrentUserModel(context);
            return this.registerAsyncIterator(userModelDef, context.getCurrentUserId(), context, "Me");
          }
        };
        const userEvents = userMetadata.Events || [];
        const instanceEvents: string[] = userEvents;
        if (instanceEvents.length) {
          const eventTypes: GraphQLFieldConfigMap<unknown, unknown> = {};
          instanceEvents.forEach(e => {
            eventTypes[e] = { type: AnyScalarType };
          });
          subscriptions["MeEvents"] = {
            type: new GraphQLObjectType({ fields: eventTypes, name: "MeEvents" }),
            subscribe: async (_source, args, context, info) => {
              if (!context.getCurrentUserId()) {
                throw new GraphQLError("Permission denied", {
                  extensions: {
                    code: "PERMISSION_DENIED"
                  }
                });
              }
              const subscribedEvents = info.fieldNodes[0]
                .selectionSet!.selections.filter(node => node.kind === "Field")
                .map(n => (<FieldNode>n).name.value);
              const userModelDef = await this.getCurrentUserModel(context);
              return this.registerAsyncEventIterator(
                userModelDef,
                context.getCurrentUserId(),
                subscribedEvents,
                context,
                "MeEvents"
              );
            }
          };
        }
      }
    } else {
      this.log("WARN", "Cannot expose me, user model is not exposed or get is restricted or type is not unavailable");
    }
  }

  const services = useCore().getServices();
  for (const i in services) {
    if ((services[i] as any)?.getClientEvents === undefined) {
      continue;
    }

    const events: string[] = (services[i] as any)?.getClientEvents() || [];
    if (events.length === 0) {
      continue;
    }
    const fields: GraphQLFieldConfigMap<unknown, unknown> = {};
    events.forEach(e => {
      fields[e] = { type: AnyScalarType };
    });
    const id = `${i}Events`;
    subscriptions[id] = {
      type: new GraphQLObjectType({
        fields,
        name: id
      }),
      subscribe: async (_source, args, context, info) => {
        const fieldsMap: Record<string, (evt: unknown) => unknown> = {};
        const authorized = (event: string) => (services[i] as any)?.authorizeClientEvent?.(event, context) !== false;
        await refreshSessionRoles(context);
        (info.fieldNodes[0].selectionSet?.selections || [])
          .filter(node => node.kind === "Field")
          .map(n => (<FieldNode>n).name.value)
          .filter(authorized)
          .forEach(
            n =>
              (fieldsMap[n] = evt =>
                evt === undefined || !authorized(n)
                  ? undefined
                  : this.eventPayload(`${id}.${n}`, () => publicCopyAsync(evt, context)))
          );
        return new EventIterator(services[i], listenAs(context, fieldsMap), id, {}).iterate();
      }
    };
  }

  // Copy the rootFields that can be subscribed, without resolver
  for (const i in rootFields) {
    if (rootFields[i].subscribe) subscriptions[i] ??= { ...rootFields[i], resolve: undefined };
  }
  // Operations (service operations, model and behaviour actions) next to the model schema; added after the copy
  // above on purpose: a query operation is not a subscription
  this.addOperationFields(rootFields, mutations, subscriptions);
  if (this.parameters.globalSubscription) {
    // Create global type based on all previous subscriptions
    subscriptions["Aggregate"] = {
      type: new GraphQLObjectType({
        fields: () =>
          Object.fromEntries(Object.entries(subscriptions).map(([name, field]) => [name, aggregateField(name, field)])),
        name: "AggregateSubscriptions"
      }),
      subscribe: async (_source, args2, context, info) => {
        const iterators: Record<string, unknown> = {};
        const opened = new Map<string, () => unknown>();
        for (const field of (info.fieldNodes[0].selectionSet?.selections || []).filter(node => node.kind === "Field")) {
          const name = (<FieldNode>field).name.value;
          // A field without a subscription (`__typename`) has nothing to merge. The subscription is taken from the
          // schema, not from the field definitions: it sanitizes its arguments
          const subscribe = this.schema.getSubscriptionType()!.getFields()[name]?.subscribe;
          if (!subscribe) continue;
          // The events are merged by field name: there is one subscription per field
          if (opened.has(name)) {
            throw new GraphQLError(`Aggregate cannot select ${name} more than once`, {
              extensions: { code: "BAD_USER_INPUT" }
            });
          }
          const args: Record<string, unknown> = {};
          (<FieldNode>field).arguments?.forEach(arg => {
            // Literal values only: a list, an object, a variable or null has no `value`
            args[arg.name.value] = "value" in arg.value ? arg.value.value : undefined;
          });
          opened.set(name, () =>
            subscribe(_source, args, context, <any>{
              fieldNodes: [field] // Abusing a bit the builder currently
            })
          );
        }
        // Refused before any subscription is opened
        this.countOperation(context, opened.size);
        await Promise.all(
          [...opened].map(async ([name, open]) => {
            iterators[name] = await open();
          })
        );
        return MergedIterator.iterate({
          Aggregate: MergedIterator.iterate(iterators, true, data => {
            return Object.values(data).pop();
          })
        });
      }
    };
  }
  this.schema = this.getGraphQLSchema(rootFields, mutations, subscriptions);
  // Regenerated after init (operations registered later): serve the new schema
  if (this.handler) this.createHandlers();
}

/**
 * Expose the registered operations, except the model CRUD the model schema already serves: read-only ones as
 * queries, the others as mutations, server-streaming ones as subscriptions
 * @param rootFields - query fields
 * @param mutations - mutation fields
 * @param subscriptions - subscription fields
 * @throws Error when a field name is already defined
 */
export function addOperationFields(
  this: any,
  rootFields: GraphQLFieldConfigMap<any, any>,
  mutations: GraphQLFieldConfigMap<any, any>,
  subscriptions: GraphQLFieldConfigMap<any, any>
): void {
  const exposed = createOperationFilter(this.parameters.exposeOperations);
  const targets = { query: rootFields, mutation: mutations, subscription: subscriptions };
  const owners = new Map<string, string>();
  const operations = useInstanceStorage().operations ?? {};
  for (const id of Object.keys(operations).sort()) {
    const op = operations[id];
    if (!exposed(id)) continue;
    const placement = graphqlPlacement(id, op);
    if (!placement) continue;
    const target = targets[placement.kind];
    const key = `${placement.kind}.${placement.name}`;
    if (placement.kind === "subscription" && placement.name === "Aggregate" && this.parameters.globalSubscription) {
      throw new Error(
        `GraphQL subscription field Aggregate of operation ${id} is already defined by the global Aggregate subscription (globalSubscription): rename it with @Operation({ graphql: { subscription: "…" } })`
      );
    }
    if (target[placement.name]) {
      throw new Error(
        `GraphQL ${placement.kind} field ${placement.name} of operation ${id} is already defined by ${owners.get(key) ?? "the model schema"}: rename it with @Operation({ graphql: { ${placement.kind}: "…" } })`
      );
    }
    owners.set(key, `operation ${id}`);
    this.operationPlacements[id] = placement;
    const base = operationTypeName(id);
    const { args, toInput } = this.operationArgs(op, base);
    const type = this.operationOutputType(op, base);
    const description = op.description || op.summary;
    // The arguments are the operation input: sanitized by callOperation from the operation input schema, like the
    // body of the same operation over REST
    const extensions = { [RAW_ARGS]: Object.keys(args) };
    target[placement.name] =
      placement.kind === "subscription"
        ? {
            type,
            args,
            description,
            extensions,
            subscribe: async (_source, fieldArgs, context) =>
              this.subscribeOperation(id, op, toInput(fieldArgs), context),
            resolve: wholeSource
          }
        : {
            type,
            args,
            description,
            extensions,
            resolve: async (_source, fieldArgs, context) => this.runOperation(id, op, toInput(fieldArgs), context)
          };
    this.log("INFO", `Add GraphQL ${placement.kind}`, placement.name, "for operation", id);
  }
}

/**
 * GraphQL arguments of an operation: one per input schema property, or a single `input` argument
 * @param op - operation
 * @param base - type name prefix
 * @returns the arguments and how to turn them back into the operation input
 */
export function operationArgs(
  this: any,
  op: OperationDefinition,
  base: string
): { args: GraphQLFieldConfigArgumentMap; toInput: (args: Record<string, unknown>) => unknown } {
  const schema = op.input && op.input !== "void" ? (this.app.getSchema(op.input) as JSONSchema7) : undefined;
  if (!schema) {
    return { args: {}, toInput: () => undefined };
  }
  const resolved = this.getJsonSchemaDefinition(schema, schema.definitions);
  const properties = resolved.properties ?? {};
  const names = Object.keys(properties);
  if (resolved.type === "object" && names.length > 0 && names.every(name => GRAPHQL_NAME.test(name))) {
    const required = new Set(resolved.required ?? []);
    const args: GraphQLFieldConfigArgumentMap = {};
    for (const name of names) {
      const converted = this.getGraphQLSchemaFromSchema(
        this.getJsonSchemaDefinition(properties[name] as JSONSchema7, resolved.definitions ?? schema.definitions),
        `${base}Input_${name}`,
        true
      );
      // A property the converter cannot map still is an argument: the Object scalar takes anything
      const type = (converted?.type ?? AnyScalarType) as GraphQLNullableInputType;
      args[name] = {
        type: required.has(name) ? new GraphQLNonNull(type) : type,
        description: converted?.description
      };
    }
    return {
      args,
      toInput: fieldArgs =>
        Object.fromEntries(
          Object.entries(fieldArgs).map(([k, v]) => [k, args[k] ? restoreInputKeys(args[k].type, v) : v])
        )
    };
  }
  const converted = this.getGraphQLSchemaFromSchema(resolved, `${base}Input`, true);
  const type = (converted?.type ?? AnyScalarType) as GraphQLInputType;
  return {
    args: { input: { type } },
    toInput: fieldArgs => restoreInputKeys(type, fieldArgs.input)
  };
}

/**
 * GraphQL type of an operation result
 * @param op - operation
 * @param base - type name prefix
 * @returns the model type for a model output, Boolean for void, else the converted output schema
 */
export function operationOutputType(this: any, op: OperationDefinition, base: string): GraphQLOutputType {
  if (!op.output || op.output === "void") {
    return GraphQLBoolean;
  }
  if (this.modelsMap[op.output]) {
    return this.modelsMap[op.output];
  }
  const schema = this.app.getSchema(op.output) as JSONSchema7;
  const converted =
    schema &&
    this.getGraphQLSchemaFromSchema(this.getJsonSchemaDefinition(schema, schema.definitions), `${base}Output`);
  return (converted?.type ?? AnyScalarType) as GraphQLOutputType;
}

/**
 * Assemble the final GraphQLSchema from root query fields, mutations, and subscriptions
 * @param rootFields - top-level query fields
 * @param mutations - mutation fields
 * @param subscription - subscription fields
 * @returns the constructed GraphQLSchema
 */
export function getGraphQLSchema(
  this: any,
  rootFields: ThunkObjMap<GraphQLFieldConfig<any, any, any>>,
  mutations: ThunkObjMap<GraphQLFieldConfig<any, any, any>> = {},
  subscription: ThunkObjMap<GraphQLFieldConfig<any, any, any>> = {}
): GraphQLSchema {
  // Emit Webda.GraphQL.Schema to allow other services to contribute
  (this as any).emit("Webda.GraphQL.Schema", {
    rootFields,
    mutations,
    subscription
  });
  // Every resolver, the ones other services contributed included, receives sanitized arguments
  return sanitizeFieldArguments(
    convertObjectFields(
      new GraphQLSchema({
        query: new GraphQLObjectType({
          name: "Query",
          fields: rootFields
        }),
        types: Object.values(this.modelsMap),
        subscription:
          Object.keys({ ...subscription }).length > 0
            ? new GraphQLObjectType({ fields: { ...subscription }, name: "Subscription" })
            : null,
        mutation:
          Object.keys(mutations).length > 0 ? new GraphQLObjectType({ fields: mutations, name: "Mutations" }) : null
      })
    )
  );
}
