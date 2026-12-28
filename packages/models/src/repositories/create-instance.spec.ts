import { suite, test } from "@webda/test";
import * as assert from "assert";
import { UuidModel } from "../model.model.js";
import { MemoryRepository } from "./memory";
import { EventRepository } from "./event";
import { registerRepository, useRepository } from "./hooks";
import type { Repository } from "./repository";

/** Model with a value held outside its own enumerable fields */
class Note extends UuidModel {
  text: string;
  get shout(): string {
    return (this as any)._shout;
  }
  set shout(value: string) {
    Object.defineProperty(this, "_shout", { value, enumerable: false, writable: true, configurable: true });
  }
}
Note.registerSerializer();
(Note as any).Metadata = { Identifier: "Test/Note", Subclasses: [] };

@suite
class CreateInstanceTest {
  @test
  async createStoresTheGivenInstanceAndRefusesAnExistingKey() {
    for (const repo of [
      new MemoryRepository(Note, ["uuid"]),
      new EventRepository(Note, ["uuid"], new MemoryRepository(Note, ["uuid"]))
    ]) {
      const note = new Note();
      note.text = "first";
      note.shout = "HEY";
      // The instance prepared by the caller is the one created: nothing it holds is lost by a copy
      const created = await repo.create(note as any);
      assert.strictEqual(created, note);
      assert.strictEqual((created as any).shout, "HEY");
      const other = new Note();
      other.uuid = note.uuid;
      other.text = "second";
      await assert.rejects(() => repo.create(other as any), /^Error: Already exists/);
      assert.strictEqual((await repo.get(note.uuid)).text, "first");
    }
  }

  @test
  async aModelCanWrapItsRepository() {
    class Wrapped extends Note {
      static prefix = "wrapped";
      static wrapRepository(repository: Repository<any>): Repository<any> {
        const create = async (data: any) => repository.create({ ...data, text: `${this.prefix} ${data.text}` });
        return Object.assign(Object.create(repository), { create });
      }
    }
    Wrapped.registerSerializer();
    (Wrapped as any).Metadata = { Identifier: "Test/Wrapped", Subclasses: [] };
    const repository = new MemoryRepository(Wrapped, ["uuid"]);
    registerRepository(Wrapped, repository as any);
    // Every write goes through it, from the class or from a reference
    const { uuid } = await Wrapped.create({ text: "one" } as any);
    await Wrapped.ref("two").create({ text: "two" } as any);
    assert.strictEqual((await repository.get(uuid)).text, "wrapped one");
    assert.strictEqual((await repository.get("two")).text, "wrapped two");

    const plain = new MemoryRepository(Note, ["uuid"]);
    registerRepository(Note, plain as any);
    assert.strictEqual(useRepository(Note), plain);
  }
}
