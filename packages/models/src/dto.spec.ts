import { suite, test } from "@webda/test";
import * as assert from "assert";
import { JSONUtils } from "@webda/utils";
import { UuidModel } from "./model.model.js";
import { hasAsyncDTO, MAX_CONCURRENT_DTO, modelDTO, toJSONData, toPublicForm, toPublicFormAsync } from "./dto.js";

/** Never in what is sent */
const SECRET = "TOP-SECRET";
/** Metadata of a model whose `secret` is `@serverOnly` */
const SERVER_ONLY = { Schemas: { ServerOnly: { properties: { secret: { serverOnly: true } } } } };

/**
 * What a transport sends
 * @param value - an operation result
 * @returns the text
 */
function sent(value: any): string {
  return JSONUtils.stringify(toPublicForm(value), undefined, 0);
}

/**
 * Create an object of a class with a secret
 * @param clazz - its class
 * @param fields - its other attributes
 * @returns the object
 */
function withSecret(clazz: new () => any, fields: any): any {
  return Object.assign(new clazz(), { secret: SECRET }, fields);
}

/** Hides its secret with the default toDTO() */
class Default extends UuidModel {
  static Metadata: any = SERVER_ONLY;
}

/** Hides its secret in its own toDTO() */
class Custom extends UuidModel {
  /** @override */
  toDTO(): any {
    const { secret, ...dto } = super.toDTO() as any;
    return dto;
  }
}

/** Its public form is itself */
class Itself extends UuidModel {
  static Metadata: any = SERVER_ONLY;
  /** @override */
  toDTO(): any {
    return this;
  }
}

const TREE = {
  properties: {
    secret: { serverOnly: true },
    settings: { type: "object", properties: { token: { serverOnly: true } } },
    parent: { $ref: "#/definitions/Tree" },
    children: { type: "array", items: { $ref: "#/definitions/Tree" } }
  }
};

/** Holds models of its own class, as the compiler records it: a recursive schema */
class Tree extends UuidModel {
  static Metadata: any = { Schemas: { ServerOnly: { ...TREE, definitions: { Tree: TREE } } } };
  /** The one above */
  parent?: any;
  /** The ones below */
  children: any[] = [];
}

/** Its public form is its `latest`, another object of its class, if any; hides its secret by itself */
class Version extends UuidModel {
  /** The other object */
  latest?: any;
  /** @override */
  toDTO(): any {
    if (this.latest) return this.latest;
    const { secret, ...dto } = super.toDTO() as any;
    return dto;
  }
}

/** Its public form is its `latest`, another object of its class, if any */
class Latest extends UuidModel {
  static Metadata: any = SERVER_ONLY;
  /** The other object */
  latest?: any;
  /** @override */
  toDTO(): any {
    return this.latest ?? super.toDTO();
  }
}

/** Its public form holds other values as they are */
class Holding extends UuidModel {
  /** The values */
  held?: any;
  /** @override */
  toDTO(): any {
    return { uuid: this.uuid, held: this.held };
  }
}

/** Serialized as another value */
class Serialized extends UuidModel {
  /** The value */
  held?: any;
  /** @override */
  toJSON(): any {
    return this.held;
  }
}

/** Not a model */
class Page {
  /**
   * Create a page
   * @param held - what it holds
   */
  constructor(public held: any) {}
}

/** Not a model, with a toJSON() of its own */
class ArrowPage extends Page {
  /**
   * What is serialized
   * @returns the page
   */
  toJSON = () => this;
}

/** Reads what it sends from elsewhere */
class Slow extends UuidModel {
  /** The ones running, and the most there were */
  static running = 0;
  static most = 0;
  /**
   * Read the creator
   * @returns the public form
   */
  async toDTOAsync(): Promise<{ uuid: string; creator: { name: string } }> {
    Slow.most = Math.max(Slow.most, ++Slow.running);
    const { secret, ...dto } = super.toDTO() as any;
    await new Promise(resolve => setImmediate(resolve));
    Slow.running--;
    return { ...dto, creator: { name: "Ada" } };
  }
}

/** Its public form is itself, once it is known */
class SlowItself extends UuidModel {
  static Metadata: any = SERVER_ONLY;
  /**
   * Nothing to add
   * @returns itself
   */
  async toDTOAsync(): Promise<this> {
    return this;
  }
}

/** Its public form is the one of another asynchronous model */
class SlowChain extends UuidModel {
  /**
   * Hand over to another model
   * @returns the model
   */
  async toDTOAsync(): Promise<Slow> {
    return withSecret(Slow, { uuid: "chained" });
  }
}

/** Its public form is always a new model */
class SlowForever extends UuidModel {
  /**
   * Never plain data
   * @returns a new model
   */
  async toDTOAsync(): Promise<SlowForever> {
    return new SlowForever();
  }
}

/** Its synchronous method is not */
class Promised extends UuidModel {
  /** @override */
  toDTO(): any {
    return Promise.reject(new Error("never read"));
  }
}

/** Cannot be sent */
class SlowFailure extends UuidModel {
  /**
   * Fail before any promise
   */
  toDTOAsync(): Promise<any> {
    throw new Error("no creator");
  }
}

@suite
class AsyncPublicFormTest {
  @test
  async awaitsTheModelsWhereverTheyAre() {
    const value = {
      first: withSecret(Slow, { uuid: "a" }),
      list: [withSecret(Slow, { uuid: "b" }), withSecret(Default, { uuid: "c" }), 3],
      // Its default toDTO() is not called: the model it holds is awaited
      holder: Object.assign(new Default(), { uuid: "d", inner: withSecret(Slow, { uuid: "e" }) }),
      ["__proto__"]: withSecret(Slow, { uuid: "f" })
    };
    const result = await toPublicFormAsync(value);
    assert.ok(!JSON.stringify(result).includes(SECRET));
    const { ["__proto__"]: own, ...others } = JSON.parse(JSON.stringify(result));
    assert.deepStrictEqual(others, {
      first: { uuid: "a", creator: { name: "Ada" } },
      list: [{ uuid: "b", creator: { name: "Ada" } }, { uuid: "c" }, 3],
      holder: { uuid: "d", inner: { uuid: "e", creator: { name: "Ada" } } }
    });
    // An own attribute, not the prototype of the copy
    assert.deepStrictEqual(own, { uuid: "f", creator: { name: "Ada" } });
    assert.strictEqual(Object.getPrototypeOf(result), Object.prototype);
  }

  @test
  async theValueItself() {
    assert.deepStrictEqual(await toPublicFormAsync(withSecret(Slow, { uuid: "a" })), {
      uuid: "a",
      creator: { name: "Ada" }
    });
    assert.deepStrictEqual(await toPublicFormAsync(withSecret(SlowChain, { uuid: "a" })), {
      uuid: "chained",
      creator: { name: "Ada" }
    });
    assert.deepStrictEqual(await toPublicFormAsync([withSecret(SlowChain, { uuid: "a" })]), [
      { uuid: "chained", creator: { name: "Ada" } }
    ]);
    // Its own public form: only its server-only attributes are removed
    assert.deepStrictEqual(await toPublicFormAsync(withSecret(SlowItself, { uuid: "a", name: "kept" })), {
      uuid: "a",
      name: "kept"
    });
    // Nothing to wait for
    assert.deepStrictEqual(await toPublicFormAsync({ a: [1, withSecret(Custom, { uuid: "c" })] }), {
      a: [1, { uuid: "c" }]
    });
    assert.strictEqual(await toPublicFormAsync(undefined), undefined);
    await assert.rejects(() => toPublicFormAsync([withSecret(SlowFailure, {})]), /no creator/);
    await assert.rejects(
      () => toPublicFormAsync([new SlowForever()]),
      /The public form of SlowForever is always another model: its toDTOAsync\(\) must resolve/
    );
  }

  @test
  async aBoundedNumberRunTogether() {
    Slow.most = 0;
    const page = Array.from({ length: MAX_CONCURRENT_DTO * 2 + 1 }, (_, i) => withSecret(Slow, { uuid: `u${i}` }));
    const result = await toPublicFormAsync(page);
    assert.deepStrictEqual(
      result.map((item: any) => item.uuid),
      page.map(item => item.uuid)
    );
    // Together, so that what they read is grouped
    assert.strictEqual(Slow.most, MAX_CONCURRENT_DTO);
  }

  @test
  whatAModelSaysOfItself() {
    assert.ok(hasAsyncDTO(new Slow()) && !hasAsyncDTO(new Default()) && !hasAsyncDTO(undefined));
    assert.ok(modelDTO(new Slow()) instanceof Promise);
    assert.deepStrictEqual(modelDTO(withSecret(Custom, { uuid: "c" })), { uuid: "c" });
    // toDTO() is synchronous
    const message =
      /The toDTO\(\) of Promised returned a promise: an asynchronous public form is written in toDTOAsync/;
    assert.throws(() => modelDTO(new Promised()), message);
    assert.throws(() => toPublicForm([new Promised()]), message);
  }

  @test
  refusedWhereNothingWaits() {
    const slow = withSecret(Slow, { uuid: "a" });
    const message = /Slow has a toDTOAsync\(\): build the public form with toPublicFormAsync\(\)/;
    assert.throws(() => toPublicForm(slow), message);
    assert.throws(() => toPublicForm({ list: [slow] }), message);
    // The default toDTO() of a model holding it
    assert.throws(() => Object.assign(new Default(), { inner: slow }).toDTO(), message);
    // Its own toDTO() is the default one
    assert.strictEqual((slow.toDTO() as any).uuid, "a");
  }
}

@suite
class PublicFormTest {
  @test
  anotherObjectOfTheSameClassIsConverted() {
    const b = withSecret(Latest, { uuid: "b" });
    const a = withSecret(Latest, { uuid: "a", latest: b });
    assert.strictEqual(sent(a), '{"uuid":"b"}');
    // Whatever comes first, no copy of the stored form is used again
    assert.strictEqual(sent([a, b]), '[{"uuid":"b"},{"uuid":"b"}]');
    assert.strictEqual(sent([b, a]), '[{"uuid":"b"},{"uuid":"b"}]');
    // Held by another model, with the default toDTO() or not
    const held = [withSecret(Default, { uuid: "d", a }), withSecret(Itself, { uuid: "d", a })];
    for (const holder of held) assert.deepStrictEqual(JSON.parse(sent(holder)), { uuid: "d", a: { uuid: "b" } });
    assert.deepStrictEqual(held[0].toDTO(), { uuid: "d", a: { uuid: "b" } });
    // Plain objects with a toDTO() share their constructor too
    const plain = { secret: SECRET, toDTO: () => ({ ok: 1 }) };
    assert.strictEqual(sent([{ toDTO: () => plain }, plain]), '[{"ok":1},{"ok":1}]');
  }

  @test
  aModelThatIsItsOwnPublicFormHasNoServerOnlyAttribute() {
    const itself = withSecret(Itself, { uuid: "i", child: withSecret(Itself, { uuid: "c" }) });
    assert.deepStrictEqual(JSON.parse(sent([itself, itself])), [
      { uuid: "i", child: { uuid: "c" } },
      { uuid: "i", child: { uuid: "c" } }
    ]);
    assert.strictEqual(itself.secret, SECRET, "the object is not modified");
    // What its toJSON() returns are its attributes, also when they were already walked as plain data
    const data = { uuid: "s", secret: "plain data" };
    const serialized = Object.assign(new Itself(), { toJSON: () => data });
    assert.deepStrictEqual(JSON.parse(sent([data, serialized, data])), [data, { uuid: "s" }, data]);
  }

  @test
  aPublicFormThatNeverEndsIsRefused() {
    /** Returns a new object of its class each time */
    class Clone extends UuidModel {
      /** @override */
      toDTO(): any {
        return Object.assign(new Clone(), this);
      }
    }
    const clone = withSecret(Clone, { uuid: "c" });
    assert.throws(() => toPublicForm(clone), /public form of Clone is always another model/);
    assert.throws(() => (withSecret(Default, { clone }) as Default).toDTO(), /public form of Clone/);
    // Two objects handing over to each other
    const a: any = Object.create(null);
    const b = { toDTO: () => a };
    a.toDTO = () => b;
    assert.throws(() => toPublicForm(a), /public form of an object is always another model/);
    // A DTO serialized as its own model
    const model: any = { secret: SECRET };
    model.toDTO = () => ({ toJSON: () => model });
    assert.throws(() => toPublicForm(model), /public form of Object is always another model/);
  }

  @test
  aLongChainOfModelsIsFollowed() {
    let version = withSecret(Version, { uuid: "0" });
    for (let i = 1; i < 1000; i++) version = withSecret(Version, { uuid: String(i), latest: version });
    assert.strictEqual(sent(version), '{"uuid":"0"}');
    const longer = withSecret(Version, { uuid: "1000", latest: version });
    assert.throws(() => toPublicForm(longer), /public form of Version is always another model/);
  }

  @test
  modelsHoldingEachOtherTakeALinearTime() {
    for (const count of [3, 50]) {
      const parent = withSecret(Tree, { uuid: "p", settings: { token: SECRET, ok: 1 } });
      parent.children = Array.from({ length: count }, (_, i) => withSecret(Tree, { uuid: `c${i}`, parent }));
      const start = Date.now();
      const form = toPublicForm(parent);
      const text = sent([parent, parent.children]);
      assert.throws(() => parent.toDTO(), /circular/);
      assert.ok(Date.now() - start < 2000, `${count} children: ${Date.now() - start} ms`);
      assert.strictEqual(form.children.length, count);
      assert.deepStrictEqual(form.settings, { ok: 1 });
      for (const child of form.children) {
        assert.strictEqual(child.parent, form);
        assert.ok(!("secret" in child));
      }
      assert.ok(!text.includes(SECRET), text);
    }
  }

  @test
  aToJSONFunctionIsNotCopied() {
    const model = withSecret(Default, { uuid: "m" });
    const page = new ArrowPage(model);
    const own: any = { model };
    own.toJSON = () => own;
    for (const value of [page, [page], { page }, own, new Page(own), withSecret(Default, { page, own })]) {
      const text = sent(value);
      assert.ok(!text.includes(SECRET), text);
      assert.ok(text.includes('"uuid":"m"'), text);
    }
    assert.strictEqual(sent({ a: () => 1, b: [() => 1], c: 1 }), '{"b":[null],"c":1}');
    assert.strictEqual(
      toPublicForm(() => 1),
      undefined
    );
    // A `__proto__` entry, as JSON.parse() creates one, is an entry like the others
    const text = '{"__proto__":{"a":1},"b":2}';
    assert.strictEqual(sent(JSON.parse(text)), text);
  }

  @test
  aModelReturnedByAToJSONIsConverted() {
    const model = withSecret(Default, { uuid: "m" });
    const serialized = Object.assign(new Serialized(), { held: model });
    const dto = { toDTO: () => ({ toJSON: () => model }) };
    assert.strictEqual(sent([serialized, dto]), '[{"uuid":"m"},{"uuid":"m"}]');
    // Without a class
    const bare = Object.assign(Object.create(null), { uuid: "b", toDTO: () => bare });
    assert.strictEqual(sent(bare), '{"uuid":"b"}');
    const holder: any = Object.assign(new Default(), { serialized, dto });
    assert.deepStrictEqual(holder.toDTO(), JSON.parse(sent(holder)));
    assert.deepStrictEqual(holder.toDTO().serialized, { uuid: "m" });
    assert.deepStrictEqual(holder.toDTO().dto, { uuid: "m" });
    assert.deepStrictEqual(serialized.toDTO(), { uuid: "m" });
    // toJSON() is given the key, as by the serializer
    const keyed = { toJSON: (key: string) => `key:${key}` };
    assert.strictEqual(sent({ a: keyed, b: [keyed] }), '{"a":"key:a","b":["key:0"]}');
  }

  @test
  circularReferences() {
    const parent = withSecret(Default, { uuid: "p" });
    parent.child = withSecret(Default, { uuid: "c", parent });
    const copy = toPublicForm(parent);
    assert.strictEqual(copy.child.parent, copy);
    assert.ok(!sent(parent).includes(SECRET));
    // The default toDTO() throws, as documented, also through the toDTO() of another model
    assert.throws(() => parent.toDTO(), /circular/);
    const custom = withSecret(Custom, { uuid: "x" });
    custom.other = withSecret(Custom, { uuid: "y", custom });
    assert.throws(() => custom.toDTO(), /circular/);
    // Nothing is left behind by the failure
    delete custom.other;
    assert.deepStrictEqual(custom.toDTO(), { uuid: "x" });
  }

  @test
  deeplyNestedModels() {
    let model = withSecret(Default, { uuid: "0" });
    for (let i = 1; i <= 2000; i++) model = withSecret(Default, { uuid: String(i), child: model });
    let dto: any = model.toDTO();
    let depth = 0;
    for (; dto; dto = dto.child) {
      assert.strictEqual(dto.secret, undefined);
      depth++;
    }
    assert.strictEqual(depth, 2001);
  }

  @test
  deeplyNestedStructures() {
    // Neither the models nor what holds them use the stack
    let value: any = withSecret(Default, { uuid: "0" });
    for (let i = 1; i <= 20000; i++) value = withSecret(Default, { uuid: String(i), child: [{ value }] });
    for (const result of [toPublicForm(value), value.toDTO()]) {
      let depth = 0;
      for (let dto = result; dto; dto = dto.child?.[0].value) {
        assert.strictEqual(dto.secret, undefined);
        depth++;
      }
      assert.strictEqual(depth, 20001);
    }
  }

  @test
  jsonDataIsTheOneOfTheSerializer() {
    const shared = { a: 1 };
    const value = {
      scalars: ["", "text", true, false, 0, -0, 1.5, NaN, Infinity, null, undefined, Symbol("s")],
      missing: undefined,
      symbol: Symbol("s"),
      dates: [new Date(0), new Date(NaN)],
      binary: [Buffer.from("ab"), new Uint8Array([1, 2])],
      boxed: [new String("s"), new Number(1), new Boolean(false)],
      empty: [[], {}],
      shared: [shared, { shared }]
    };
    Object.defineProperty(value, "__proto__", { value: { own: true }, enumerable: true });
    const data = toJSONData(value);
    assert.deepStrictEqual(data, JSON.parse(JSON.stringify(value)));
    assert.strictEqual(JSON.stringify(data), JSON.stringify(value));
    assert.notStrictEqual(data.shared[0], data.shared[1].shared);
    assert.throws(() => toJSONData({ big: [1n] }), TypeError);
    const circular: any = { items: [] };
    circular.items.push(circular);
    assert.throws(() => toJSONData(circular), /circular/);
  }

  @test
  nestedOverridesHaveALimit() {
    /**
     * Create models that hold each other, whose toDTO() calls the default one
     * @param count - how many
     * @returns the one that holds all the other ones
     */
    const nest = (count: number) => {
      let model = withSecret(Custom, { uuid: "1" });
      for (let i = 2; i <= count; i++) model = withSecret(Custom, { uuid: String(i), child: model });
      return model;
    };
    let depth = 0;
    for (let dto = nest(100).toDTO(); dto; dto = dto.child) {
      assert.strictEqual(dto.secret, undefined);
      depth++;
    }
    assert.strictEqual(depth, 100);
    const tooDeep = { name: "RangeError", message: /More than 100 models hold each other.*Custom is too deep/ };
    assert.throws(() => nest(101).toDTO(), tooDeep);
    assert.throws(() => toPublicForm([nest(101)]), tooDeep);
    // Nothing is left behind by the failure
    assert.strictEqual(sent(nest(100)).includes(SECRET), false);
  }

  @test
  noSecretInAnyStructure() {
    let state = 1;
    /**
     * Pseudo random number, the same ones in each run
     * @param max - upper bound, excluded
     * @returns an integer
     */
    const random = (max: number) => {
      state = (state * 48271) % 2147483647;
      return state % max;
    };
    let refused = 0;
    let answered = 0;
    const runs = 300;
    for (let run = 0; run < runs; run++) {
      const objects: any[] = [];
      const vault: any = { uuid: "vault", secret: SECRET };
      /**
       * A value: an object already made (shared, or circular), a new one, or a scalar
       * @param depth - how deep it is
       * @returns the value
       */
      const value = (depth: number): any => {
        if (objects.length && random(8) === 0) return objects[random(objects.length)];
        if (depth > 4) return "public";
        const uuid = `u${objects.length}`;
        const make = [
          () => new Default(),
          () => new Custom(),
          () => new Itself(),
          () => new Latest(),
          () => new Version(),
          () => new Tree(),
          () => new Holding(),
          () => new Serialized(),
          () => new Page(undefined),
          () => new ArrowPage(undefined),
          () => ({}),
          () => []
        ][random(12)];
        const object: any = make();
        objects.push(object);
        if (Array.isArray(object)) {
          object.push(value(depth + 1), value(depth + 1));
          return object;
        }
        const hides = object instanceof UuidModel && !(object instanceof Serialized);
        Object.assign(object, { uuid, held: value(depth + 1), other: value(depth + 1) });
        if (hides) object.secret = SECRET;
        if (object instanceof Latest && random(2)) object.latest = value(depth + 1);
        if (object instanceof Version) {
          // Another version, that can be sent by itself elsewhere
          const versions = objects.filter(other => other instanceof Version && other !== object);
          if (versions.length && random(4)) object.latest = versions[random(versions.length)];
        }
        if (object instanceof Tree) {
          Object.assign(object, { settings: { token: SECRET, uuid }, parent: value(depth + 1) });
          object.children = [value(depth + 1), { secret: SECRET, uuid }];
          // Trees that hold each other
          for (const tree of objects.filter(other => other instanceof Tree)) {
            if (random(2)) object.children.push(tree);
            if (random(2)) tree.children.push(object);
          }
        }
        if ((object instanceof Default || object instanceof Itself) && random(4) === 0) {
          // The same object in a hidden attribute of a model, and as the attributes of another
          object.secret = vault;
          if (random(2)) object.toJSON = () => vault;
        }
        if (!object.toJSON && random(8) === 0) {
          const target = random(2) ? object : value(depth + 1);
          object.toJSON = () => target;
        }
        if (!hides && random(8) === 0) {
          const target = value(depth + 1);
          object.toDTO = () => target;
        }
        return object;
      };
      const root = [value(0), value(0)];
      const forms = [() => sent(root), () => sent(root.slice().reverse())];
      for (const object of objects.slice(0, 10)) {
        if (object instanceof UuidModel) forms.push(() => sent(object));
        if (object instanceof Default) forms.push(() => JSON.stringify(object.toDTO()));
      }
      for (const form of forms) {
        let text: string | undefined;
        try {
          text = form();
          answered++;
        } catch (err: any) {
          // Refused, never sent: a circular model, or a public form that never ends
          assert.match(err.message, /circular|is always another model/);
          refused++;
        }
        assert.ok(!text?.includes(SECRET), `run ${run}: ${text}`);
      }
    }
    assert.ok(refused > 0 && answered > refused, `${answered} sent, ${refused} refused`);
  }
}
