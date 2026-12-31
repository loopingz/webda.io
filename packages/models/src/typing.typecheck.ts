// Compiled only by tsconfig.typecheck.json, from typing.spec.ts: what an application writes with the public types
// must compile, and what the types refuse must not.
import { Mock, UuidModel } from "./index.js";
import type { ModelLink, ModelLinksMap, Repository } from "./index.js";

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
