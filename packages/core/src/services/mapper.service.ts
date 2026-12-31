import { type ModelClass, type Repository, useRepository } from "@webda/models";
import { NotEnumerable } from "@webda/utils";
import { useApplication } from "../application/hooks.js";
import { useOutput } from "../loggers/hooks.js";
import { Command } from "./command.js";
import { Service } from "./service.js";
import { ServiceParameters } from "./serviceparameters.js";

/**
 * Mapper parameters
 */
export class MapperParameters extends ServiceParameters {
  /**
   * Keep the `ModelsMapped` attributes up to date
   *
   * @default true
   */
  enabled?: boolean;
  /**
   * Attempts to write an item of a list that changes at the same time
   *
   * @default 3
   */
  attempts?: number;
}

/**
 * A `ModelsMapped` attribute: `owner.attribute` lists the `model` objects whose `link` targets the owner
 */
export interface MappedAttribute {
  /**
   * Model declaring the `ModelsMapped`
   */
  owner: string;
  /**
   * The `ModelsMapped` attribute
   */
  attribute: string;
  /**
   * Model listed
   */
  model: string;
  /**
   * Attribute of the listed model linking to the owner
   */
  link: string;
  /**
   * Kind of the link, as compiled in `Relations`
   */
  type: string;
  /**
   * Attributes copied in each item, `uuid` aside
   */
  attributes: string[];
  /**
   * The copied attributes that are links: an item holds their keys
   */
  links: string[];
}

/**
 * An item of a `ModelsMapped`
 */
type MappedItem = { uuid: string } & Record<string, unknown>;

/**
 * Compare two lists of items, whatever their order
 * @param a - a list
 * @param b - another one
 * @returns true when they hold the same items
 */
function sameItems(a: MappedItem[], b: MappedItem[]): boolean {
  const sorted = (list: MappedItem[]) =>
    // An object is listed once
    JSON.stringify([...list].sort((x, y) => (x.uuid < y.uuid ? -1 : 1)));
  return sorted(a) === sorted(b);
}

/**
 * Keeps the `ModelsMapped` attributes of the stores that do not compute them (`Repository.computesAttribute`)
 *
 * A `ModelsMapped<T, Link, Attributes>` lists, in its owner, a copy of some attributes of each `T` linking to it. The
 * service listens to the repository events of every mapped model:
 *
 * - `Created`: the item is added to the owners the object links to
 * - `Update`, `Patch`, `PartialUpdate`, `Delete`, before the write: the owners the object links to are read
 * - `Updated`, `Patched`, `PartialUpdated`, `Deleted`: the item is removed from the owners the object left, and
 *   written in the ones it links to
 *
 * A new owner starts with an empty list. An item is written with the collection operations of the owner repository,
 * on the condition that the list did not move meanwhile.
 *
 * Limits:
 * - `Repository.deleteMany` and `updateMany` emit no per-object event: run {@link recompute} after them
 * - a failure is logged and leaves the write of the mapped object as it is: {@link recompute} corrects the list
 * - the lists are written at system level, and the events of the owner fire
 *
 * The `Core` declares it as `Mapper` when no service of this type is configured.
 *
 * @WebdaModda
 */
export class Mapper<T extends MapperParameters = MapperParameters> extends Service<T> {
  /**
   * `ModelsMapped` attributes listing each model, by listed model identifier
   */
  @NotEnumerable
  protected mapped: Map<string, MappedAttribute[]> = new Map();
  /**
   * `ModelsMapped` attributes of each model, by owner identifier
   */
  @NotEnumerable
  protected owned: Map<string, MappedAttribute[]> = new Map();
  /**
   * Identifiers of each model and of its ancestors, nearest first
   */
  @NotEnumerable
  protected lineage: Map<string, string[]> = new Map();
  /**
   * Hooked repositories of mapped models, and the attributes whose change moves an item
   */
  @NotEnumerable
  protected hooked: WeakMap<Repository<any>, Set<string>> = new WeakMap();
  /**
   * Hooked repositories of owners
   */
  @NotEnumerable
  protected hookedOwners: WeakSet<Repository<any>> = new WeakSet();
  /**
   * Owners an object linked to before a write, by repository and uid
   */
  @NotEnumerable
  protected pending: WeakMap<Repository<any>, Map<string, Map<MappedAttribute, string[]>>> = new WeakMap();

  /**
   * @override
   */
  isCritical(): boolean {
    return true;
  }

  /**
   * Listen to the repositories: the stores are initialized first, their repositories are registered
   * @returns this
   */
  async init(): Promise<this> {
    await super.init();
    this.parameters.with(({ enabled }) => {
      if (enabled) this.hookRepositories();
    });
    return this;
  }

  /**
   * Read the `ModelsMapped` attributes from the model metadata and listen to the repositories they depend on
   *
   * Idempotent: a repository is listened to once. Call it again after replacing repositories.
   */
  hookRepositories(): void {
    if (!this.parameters.enabled) {
      return;
    }
    const models: Record<string, ModelClass> = useApplication().getModels() as any;
    this.buildIndex(models);
    for (const identifier of Object.keys(models)) {
      const mapped = this.mappedOf(identifier);
      const owned = this.ownedOf(identifier);
      const repository = mapped.length || owned.length ? this.repositoryOf(identifier) : undefined;
      if (!repository) {
        continue;
      }
      if (mapped.length) {
        this.hookMapped(repository, mapped);
      }
      if (owned.length && !this.hookedOwners.has(repository)) {
        this.hookedOwners.add(repository);
        repository.on("Create", (evt: any) =>
          this.parameters.enabled ? this.beforeOwnerCreate(evt.object) : undefined
        );
      }
    }
  }

  /**
   * Listen to the repository of a mapped model
   * @param repository - the repository
   * @param mapped - the `ModelsMapped` listing a model of the repository
   */
  protected hookMapped(repository: Repository<any>, mapped: MappedAttribute[]): void {
    const names = mapped.flatMap(map => [map.link, ...map.attributes]);
    const known = this.hooked.get(repository);
    if (known) {
      names.forEach(name => known.add(name));
      return;
    }
    const watched = new Set(names);
    this.hooked.set(repository, watched);
    this.pending.set(repository, new Map());
    const enabled = <E>(listener: (evt: E) => Promise<void>) => {
      return (evt: E) => (this.parameters.enabled ? listener(evt) : undefined);
    };
    const partial = (evt: any): string[] => {
      const update = evt.partial_update;
      const increments = update.increments ?? [];
      return [
        ...(Array.isArray(increments) ? increments.map(entry => entry.property ?? entry) : Object.keys(increments)),
        update.delete_from_collection?.collection,
        update.upsert_in_collection?.collection,
        update.remove_attribute?.attribute
      ];
    };
    repository.on(
      "Created",
      enabled((evt: any) => this.after(repository, evt.object_id, evt.object, true))
    );
    repository.on(
      "Update",
      enabled((evt: any) => this.before(repository, evt.object_id))
    );
    repository.on(
      "Updated",
      enabled((evt: any) => this.after(repository, evt.object_id, evt.object, true))
    );
    repository.on(
      "Patch",
      enabled((evt: any) => this.before(repository, evt.object_id, Object.keys(evt.object)))
    );
    repository.on(
      "Patched",
      enabled((evt: any) => this.after(repository, evt.object_id, evt.object))
    );
    repository.on(
      "PartialUpdate",
      enabled((evt: any) => this.before(repository, evt.object_id, partial(evt)))
    );
    repository.on(
      "PartialUpdated",
      enabled(async (evt: any) => {
        if (!this.pending.get(repository)!.has(repository.getUID(evt.object_id))) return;
        // Gone meanwhile: its Deleted event removes the items
        const object = await repository.get(evt.object_id).catch((): undefined => undefined);
        if (object) await this.after(repository, evt.object_id, object);
      })
    );
    repository.on(
      "Delete",
      enabled((evt: any) => this.before(repository, evt.object_id))
    );
    repository.on(
      "Deleted",
      enabled((evt: any) => this.after(repository, evt.object_id))
    );
  }

  /**
   * Index the `ModelsMapped` attributes by owner and by listed model
   * @param models - the application models
   */
  protected buildIndex(models: Record<string, ModelClass>): void {
    const mapped = new Map<string, MappedAttribute[]>();
    const owned = new Map<string, MappedAttribute[]>();
    const lineage = new Map<string, string[]>();
    for (const [identifier, model] of Object.entries(models)) {
      // An entry of the application models can be undefined (a failed import)
      const metadata: any = (model as any)?.Metadata;
      if (!metadata) continue;
      lineage.set(identifier, [
        identifier,
        ...metadata.Ancestors.map((ancestor: any) =>
          typeof ancestor === "string" ? ancestor : ancestor.Metadata.Identifier
        )
      ]);
      for (const map of metadata.Relations.maps ?? []) {
        const relations = (models[map.model] as any)?.Metadata?.Relations;
        if (!relations) continue;
        const links = [relations.parent, ...(relations.links ?? [])].map((link: any) => link?.attribute);
        const entry: MappedAttribute = {
          owner: identifier,
          attribute: map.attribute,
          model: map.model,
          link: map.targetLink,
          type:
            relations.parent?.attribute === map.targetLink
              ? "PARENT"
              : (relations.links?.find((link: any) => link.attribute === map.targetLink)?.type ?? "LINK"),
          attributes: map.targetAttributes.filter((attribute: string) => attribute !== "uuid"),
          links: map.targetAttributes.filter((attribute: string) => links.includes(attribute))
        };
        mapped.set(map.model, [...(mapped.get(map.model) ?? []), entry]);
        owned.set(identifier, [...(owned.get(identifier) ?? []), entry]);
      }
    }
    this.mapped = mapped;
    this.owned = owned;
    this.lineage = lineage;
  }

  /**
   * `ModelsMapped` attributes listing a model or one of its ancestors
   * @param identifier - the model
   * @returns the attributes
   */
  mappedOf(identifier: string): MappedAttribute[] {
    return (this.lineage.get(identifier) ?? [identifier]).flatMap(model => this.mapped.get(model) ?? []);
  }

  /**
   * `ModelsMapped` attributes a model declares or inherits
   * @param identifier - the model
   * @returns the attributes
   */
  ownedOf(identifier: string): MappedAttribute[] {
    return (this.lineage.get(identifier) ?? [identifier]).flatMap(model => this.owned.get(model) ?? []);
  }

  /**
   * Repository of a model
   * @param identifier - a model
   * @returns its repository, undefined when it has none
   */
  protected repositoryOf(identifier: string): Repository<any> | undefined {
    try {
      return useRepository(useApplication().getModel(identifier) as any);
    } catch {
      // Unknown model, or a model without a store
      return undefined;
    }
  }

  /**
   * Repository holding a `ModelsMapped` attribute
   * @param map - the attribute
   * @returns the repository of its owner, undefined when it has none or computes the attribute
   */
  protected ownerRepository(map: MappedAttribute): Repository<any> | undefined {
    const repository = this.repositoryOf(map.owner);
    return repository?.computesAttribute?.(map.attribute) ? undefined : repository;
  }

  /**
   * Uids of the owners an object links to
   * @param map - the `ModelsMapped` attribute
   * @param object - an object of the listed model
   * @returns the uids, each once
   */
  protected ownerKeys(map: MappedAttribute, object: any): string[] {
    const value = object[map.link];
    if (value === undefined || value === null || value === "") return [];
    if (map.type === "LINKS_MAP") return Object.keys(JSON.parse(JSON.stringify(value)));
    const items = map.type === "LINK" || map.type === "PARENT" ? [value] : Array.from(value as Iterable<any>);
    const repository = this.repositoryOf(map.owner);
    const keys = items.map(item => {
      if (typeof item === "string" || typeof item === "number") return String(item);
      try {
        return repository?.getUID(typeof item?.getPrimaryKey === "function" ? item.getPrimaryKey() : item);
      } catch {
        // Not a key of the owner
        return undefined;
      }
    });
    return [...new Set(keys.filter(key => key !== undefined))];
  }

  /**
   * Item of an object in a `ModelsMapped`
   *
   * A link is copied as its JSON form, its key: in an item, a store would serialize the link object itself.
   * @param map - the attribute
   * @param uuid - the uid of the object
   * @param object - the object
   * @returns its `uuid` and the copied attributes it defines
   */
  protected itemOf(map: MappedAttribute, uuid: string, object: any): MappedItem {
    const item: MappedItem = { uuid };
    for (const attribute of map.attributes) {
      const value = object[attribute];
      if (value === undefined) continue;
      item[attribute] = map.links.includes(attribute) ? JSON.parse(JSON.stringify(value)) : value;
    }
    return item;
  }

  /**
   * `ModelsMapped` attributes listing an object
   * @param repository - its repository
   * @param object - an object, or its plain data
   * @returns the attributes listing its model, the one of the repository for plain data
   */
  protected mappedOfObject(repository: Repository<any>, object: any): MappedAttribute[] {
    const model = object.constructor.Metadata ? object.constructor : repository.getRootModel();
    return this.mappedOf(model.Metadata.Identifier);
  }

  /**
   * A new owner starts with an empty list
   * @param object - the owner about to be created
   */
  protected async beforeOwnerCreate(object: any): Promise<void> {
    // The repository builds the instance before the event
    for (const map of this.ownedOf(object.constructor.Metadata.Identifier)) {
      if (this.ownerRepository(map)) object[map.attribute] ??= [];
    }
  }

  /**
   * Before a write: read the owners the object links to
   * @param repository - the repository of the object
   * @param objectId - its primary key
   * @param names - the attributes the write changes, all of them when not given
   */
  protected async before(repository: Repository<any>, objectId: any, names?: string[]): Promise<void> {
    const pending = this.pending.get(repository)!;
    const uid = repository.getUID(objectId);
    // Left by a previous write of the same object that failed in the store
    pending.delete(uid);
    const watched = this.hooked.get(repository)!;
    if (names && !names.some(name => typeof name === "string" && watched.has(name.split(".")[0]))) {
      return;
    }
    // Not found: the write fails, or creates it
    const object = await repository.get(objectId).catch((): undefined => undefined);
    if (!object) return;
    pending.set(uid, new Map(this.mappedOfObject(repository, object).map(map => [map, this.ownerKeys(map, object)])));
  }

  /**
   * After a write: remove the item from the owners the object left, write it in the ones it links to
   * @param repository - the repository of the object
   * @param objectId - its primary key
   * @param object - the object as written, undefined once deleted
   * @param always - also when the owners were not read before the write
   */
  protected async after(repository: Repository<any>, objectId: any, object?: any, always?: boolean): Promise<void> {
    const pending = this.pending.get(repository)!;
    const uid = repository.getUID(objectId);
    const previous = pending.get(uid);
    pending.delete(uid);
    if (!previous && !always) return;
    const maps = new Set([...(previous?.keys() ?? []), ...(object ? this.mappedOfObject(repository, object) : [])]);
    for (const map of maps) {
      const owners = this.ownerRepository(map);
      if (!owners) continue;
      const keys = object ? this.ownerKeys(map, object) : [];
      try {
        for (const key of previous?.get(map) ?? []) {
          if (!keys.includes(key)) await this.writeItem(owners, key, map, uid);
        }
        for (const key of keys) {
          await this.writeItem(owners, key, map, uid, this.itemOf(map, uid, object));
        }
      } catch (err) {
        this.log(
          "WARN",
          `${map.owner}.${map.attribute} is not up to date for ${map.model} ${JSON.stringify(uid)}: run 'webda mapper recompute'`,
          err
        );
      }
    }
  }

  /**
   * Write or remove the item of an object in the list of an owner, unless it is already as expected
   * @param owners - the repository of the owner
   * @param key - the uid of the owner
   * @param map - the `ModelsMapped` attribute
   * @param uuid - the uid of the object
   * @param item - its item, undefined to remove it
   */
  protected async writeItem(
    owners: Repository<any>,
    key: string,
    map: MappedAttribute,
    uuid: string,
    item?: MappedItem
  ): Promise<void> {
    const attribute: any = map.attribute;
    let failure: any;
    for (let attempt = 0; attempt < this.parameters.attempts; attempt++) {
      // A link to an owner that does not exist: nothing lists the object
      const owner = await owners.get(key).catch((): undefined => undefined);
      if (!owner) return;
      const list: MappedItem[] = Array.from(owner[attribute] ?? []);
      const index = list.findIndex(current => current?.uuid === uuid);
      try {
        if (!item) {
          if (index >= 0) await owners.deleteItemFromCollection(key, attribute, index, "uuid" as never, uuid as never);
        } else if (index < 0) {
          await owners.upsertItemToCollection(key, attribute, item as any);
        } else if (!sameItems([list[index]], [item])) {
          await owners.upsertItemToCollection(key, attribute, item as any, index, "uuid" as never, uuid as never);
        }
        return;
      } catch (err) {
        // The list moved meanwhile: read it again
        failure = err;
      }
    }
    throw failure;
  }

  /**
   * Compute the `ModelsMapped` attributes again from the objects linking to their owners
   *
   * Every object of the listed models is read, and its item kept in memory until the owners are written.
   * @param model - only the attributes this model declares or is listed by
   * @param dryRun - count the owners to correct, write nothing
   * @returns the number of owners whose list was not as expected
   */
  async recompute(model?: string, dryRun: boolean = false): Promise<number> {
    this.buildIndex(useApplication().getModels() as any);
    let corrected = 0;
    for (const map of [...this.owned.values()].flat()) {
      const owners = this.ownerRepository(map);
      if (!owners || (model && map.owner !== model && map.model !== model)) continue;
      const lists = new Map<string, Map<string, MappedItem>>();
      const repositories = new Set(
        [...this.lineage.entries()]
          .filter(([, lineage]) => lineage.includes(map.model))
          .map(([identifier]) => this.repositoryOf(identifier))
          .filter(repository => repository !== undefined)
      );
      for (const repository of repositories) {
        for await (const object of repository.iterate("" as any)) {
          const uuid = repository.getUID(repository.getPrimaryKey(object));
          for (const key of this.ownerKeys(map, object)) {
            if (!lists.has(key)) lists.set(key, new Map());
            lists.get(key)!.set(uuid, this.itemOf(map, uuid, object));
          }
        }
      }
      for await (const owner of owners.iterate("" as any)) {
        const key = owners.getPrimaryKey(owner);
        const expected = [...(lists.get(owners.getUID(key))?.values() ?? [])];
        const current = owner[map.attribute];
        if (Array.isArray(current) && sameItems(current, expected)) continue;
        corrected++;
        if (!dryRun) await owners.patch(key, { [map.attribute]: expected } as any);
      }
    }
    return corrected;
  }

  /**
   * Compute the `ModelsMapped` attributes again
   * @param model - only the attributes this model declares or is listed by
   * @param dryRun - count the owners to correct, write nothing
   * @returns the exit code
   */
  @Command("mapper recompute", {
    description: "Compute the ModelsMapped attributes again from the objects linking to their owners"
  })
  async recomputeCommand(
    /** @description Only the attributes this model declares or is listed by, all of them otherwise */
    model?: string,
    /** @description Count the owners to correct, write nothing */
    dryRun: boolean = false
  ): Promise<number> {
    const corrected = await this.recompute(model, dryRun);
    useOutput(`${corrected} owner(s) ${dryRun ? "to correct" : "corrected"}`);
    return 0;
  }
}
