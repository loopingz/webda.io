// Compiled only by tsconfig.typecheck.json, from typing.spec.ts: what an application writes with the public types
// must compile, and what the types refuse must not.
import { behaviorParent, forUpdate, Mock, settable, UuidModel } from "./index.js";
import type {
  BehaviorParent,
  DTO,
  ManyToOne,
  ModelLink,
  ModelLinksMap,
  ModelLinksSimpleArray,
  Repository,
  SelfSerialized,
  Settable,
  SettableValue
} from "./index.js";
import { fieldsFromSchema } from "@webda/ql";

class Product extends UuidModel {
  @Mock.word name!: string;
  @Mock.float({ min: 1 }) accessor price!: number;
  @Mock({ kind: "sku" }) accessor sku!: string;
}

class Order extends UuidModel {
  title!: string;
  done!: boolean;
  status!: "draft" | "paid";
  tags!: string[];
  when!: Date;
  buyer!: ModelLink<Order>;
  settings!: { theme: string; deep: { level: number } };
  items!: ModelLinksMap<Product, { quantity: number }>;

  /**
   * A model patches itself with a literal of its own attributes and paths
   */
  async pay(): Promise<void> {
    await this.patch({ done: true });
    await this.patch({ title: "x", when: new Date(), status: "paid", tags: ["a"], buyer: this.buyer });
    await this.patch({
      "settings.theme": "dark",
      "settings.deep.level": 3,
      settings: { theme: "a", deep: { level: 1 } }
    });
    await this.patch({ title: undefined });
    await this.patch({ items: { p1: { quantity: 2 }, p2: { quantity: 1, uuid: "p2" } } });
    // @ts-expect-error not the type of the attribute
    await this.patch({ done: "x" });
    // @ts-expect-error not a value of the attribute
    await this.patch({ status: "other" });
    // @ts-expect-error not an attribute
    await this.patch({ nope: "x" });
    // @ts-expect-error not a path of the attribute
    await this.patch({ "settings.nope": "x" });
    // @ts-expect-error not the type of the path
    await this.patch({ "settings.deep.level": "x" });
    // @ts-expect-error a method of the framework is not an attribute
    await this.patch({ save: async () => this });
    // @ts-expect-error a method of the model is not an attribute
    await this.patch({ pay: async () => {} });
  }
}

/**
 * The same patches from outside of the model, and the methods every repository has
 * @param order - a model
 * @param repository - its repository, as `useRepository()` types it
 */
export async function outside(order: Order, repository: Repository<typeof Order>): Promise<void> {
  await order.pay();
  await order.patch({ done: true, when: "2020-01-01", "settings.theme": "x", buyer: "abc" });
  // @ts-expect-error a method of the model is not an attribute
  await order.patch({ pay: async () => {} });
  // @ts-expect-error not the type of the attribute
  await order.patch({ done: "x" });
  // @ts-expect-error not an attribute
  await order.patch({ nope: "x" });
  // @ts-expect-error not a path of the attribute
  await order.patch({ "settings.nope": "x" });
  for await (const { key, uid, former } of repository.formerUIDs()) {
    const uuid: string = key.uuid;
    const both: string[] = [uuid, uid, former];
    both.pop();
  }
  // @ts-expect-error the attributes of the link are typed
  order.items = { p1: { quantity: "2" } };
}

class Author extends UuidModel {
  name!: string;
  born!: Date;
}

/** A model with links, dates, models it holds and its own constructor */
class Article extends UuidModel {
  title!: string;
  salary!: number;
  published!: Date;
  author!: ManyToOne<Author>;
  reviewer?: ModelLink<Author>;
  tags!: ModelLinksSimpleArray<Author>;
  best!: Author;
  history!: Author[];

  /**
   * A constructor of the model hydrates its behaviors without a cast
   * @param data - initial values
   */
  constructor(data?: Partial<Settable<Article>>) {
    super(data);
    Object.assign(this, data);
    this.__hydrateBehaviors();
    this.__hydrateBehaviors(data);
  }

  /**
   * A link is given its key, the linked object or a link, and a date what a date is built from
   * @param userId - a key
   * @param user - an object
   */
  own(userId: string, user: Author): void {
    this.author = settable(userId);
    this.author = settable(user);
    this.author = settable(user.getPrimaryKey());
    this.author = settable(this.author);
    this.reviewer = settable(userId);
    this.reviewer = undefined;
    this.published = settable("2020-01-01");
    this.published = settable(12);
    this.tags = settable([userId, user]);
    this.title = settable("x");
    // @ts-expect-error a number is not the key of an author
    this.author = settable(12);
    // @ts-expect-error a link is not a title
    this.title = settable(this.author);
    // @ts-expect-error without the helper, a key is not what the attribute is read with
    this.author = userId;
  }
}

/** Sends fewer attributes than the default public form, starting from it */
class Employee extends Article {
  /**
   * Declared for the output schema
   */
  toDTO(): Omit<this, "salary">;
  /**
   * `super.toDTO()` is typed with the attributes of the class
   * @returns the default public form without the salary
   */
  toDTO(): unknown {
    const { salary, ...dto } = super.toDTO();
    const amount: number = salary;
    const title: string = dto.title;
    const published: string = dto.published;
    const author: string = dto.author;
    const best: string = dto.best.born;
    const first: string = dto.history[0].name;
    // @ts-expect-error not an attribute of the public form
    dto.nope = 1;
    // @ts-expect-error a method is not sent
    dto.save = 1;
    return [dto, amount, title, published, author, best, first][0];
  }
}

/** Sends attributes that it lists */
class Card extends Article {
  /**
   * A narrower return type is an override
   * @returns two attributes
   */
  toDTO(): { uuid: string; title: string } {
    return { uuid: this.uuid, title: this.title };
  }
}

/** Sends other attributes than its own, with an inferred return type */
class Renamed extends Article {
  /**
   * An inferred return type is an override too
   * @returns the title under another name
   */
  toDTO() {
    return { label: super.toDTO().title };
  }
}

/** Adds to what its parent sends */
class SubCard extends Card {
  /**
   * An override of an override
   * @returns the attributes of the card and one more
   */
  toDTO(): { uuid: string; title: string; extra: number } {
    return { ...super.toDTO(), extra: 1 };
  }
}

/** Has an asynchronous public form beside the default one */
class Slow extends Article {
  /**
   * Not an override: one signature says what it resolves to
   * @returns the default public form and the name of the author
   */
  async toDTOAsync(): Promise<Omit<DTO<Article>, "author"> & { author: { name: string } }> {
    const { name } = await this.author.get();
    return { ...super.toDTO(), author: { name } };
  }
}

/** Returns a promise where plain data is expected */
class Wrong extends Article {
  /**
   * The runtime refuses a promise: so does the type
   * @returns a promise
   */
  // @ts-expect-error an asynchronous public form is written in toDTOAsync()
  async toDTO(): Promise<{ title: string }> {
    return { title: this.title };
  }
}

/** A behavior reads the model that holds it without a cast: the compiler writes its `parent` getter */
export class Reviews {
  count = 0;

  /**
   * The editable form of the model, and the name of the attribute
   * @returns the path of the counter in the model
   */
  async add(): Promise<string> {
    const parent: BehaviorParent<Article> | undefined = behaviorParent<Article>(this);
    const owner = forUpdate(behaviorParent<Article>(this)!.instance);
    this.count++;
    await owner.save();
    // @ts-expect-error the model is typed
    owner.nope = 1;
    return `${parent?.attribute}.count`;
  }
}

/**
 * What a repository says of the fields of its model
 * @param repository - a repository, as `useRepository()` types it
 * @returns the names a query editor completes with, and the ones an UPDATE can set
 */
export function fields(repository: Repository<typeof Article>): string[] {
  // The `enum` of a JSON Schema holds any JSON value
  const schema = { type: "object", properties: { status: { enum: ["draft", null, { other: true }] } } };
  return [
    ...repository.getCompletionFields().map(field => field.name),
    ...(repository.getAllowedFields() ?? []),
    ...fieldsFromSchema(schema).map(field => field.name)
  ];
}

/**
 * The public forms read from outside of the models, by exported functions whose return type is inferred: the
 * declarations of this file are emitted, so each of these types can be named
 * @param article - a model that keeps the default public form
 * @param employee - a model that declares its own
 * @returns what was read
 */
export function publicForms(article: Article, employee: Employee) {
  const dto = article.toDTO();
  const sameAsDTO: DTO<Article> = dto;
  const title: string = dto.title;
  const published: string = dto.published;
  const author: string = dto.author;
  const tags: string[] = dto.tags;
  // @ts-expect-error a date is sent as a string
  const date: Date = dto.published;
  // @ts-expect-error a method is not sent
  dto.save();
  // @ts-expect-error not an attribute
  dto.nope = 1;
  const declared: Omit<Employee, "salary"> = employee.toDTO();
  const card: { uuid: string; title: string } = new Card().toDTO();
  const label: string = new Renamed().toDTO().label;
  const extra: number = new SubCard().toDTO().extra;
  const slow: Promise<{ author: { name: string }; title: string }> = new Slow().toDTOAsync();
  const awaited: DTO<Slow>["author"]["name"] = "x";
  const wrong = new Wrong();
  const serialized: SelfSerialized<{ when: Date; items: Set<Author>; run(): void }> = {
    when: "2020-01-01",
    items: [new Author()]
  };
  const accepted: SettableValue<ManyToOne<Author>> = "key";
  return {
    dto,
    sameAsDTO,
    title,
    published,
    author,
    tags,
    date,
    declared,
    card,
    label,
    extra,
    slow,
    awaited,
    wrong,
    serialized,
    accepted
  };
}

/**
 * The same value, from an arrow function
 * @param employee - a model
 * @returns its public form
 */
export const employeeForm = (employee: Employee) => employee.toDTO();
