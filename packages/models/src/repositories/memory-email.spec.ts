import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { Email } from "../email.js";
import { UuidModel } from "../model.model.js";
import { WEBDA_STORAGE } from "../storable.js";
import { MemoryRepository } from "./memory.js";

/** A model whose `Email` accessor is written by hand, as the content mapper generates it */
class Person extends UuidModel {
  get email(): any {
    return this[WEBDA_STORAGE]["email"];
  }
  set email(value: any) {
    this[WEBDA_STORAGE]["email"] = value === undefined || value === null ? value : new Email(value);
  }
}

/** A model with accessors and no `Email`, whose constructor needs data */
class Demanding extends UuidModel {
  constructor(data: any) {
    super(data);
    if (!data.name) throw new Error("name is required");
  }
  set label(value: string) {
    this[WEBDA_STORAGE]["label"] = value;
  }
}

/** Gives access to the protected helper */
class Exposed extends MemoryRepository<any> {
  /**
   * @param data - data to coerce
   * @returns the coerced data
   */
  coerce<D>(data: D): D {
    return this.coerceEmails(data);
  }
}

@suite
class MemoryEmailCoercionTest {
  @test
  frozenData() {
    const repo = new Exposed(Person, ["uuid"]);
    for (const address of [" Jane@X.com ", "jane@x.com"]) {
      const data = Object.freeze({ email: address, other: 1 });
      assert.deepStrictEqual(repo.coerce(data), { email: "jane@x.com", other: 1 });
      assert.strictEqual(data.email, address, "the data of the caller is not changed");
    }
  }

  @test
  getterOnlyData() {
    const repo = new Exposed(Person, ["uuid"]);
    const data = {
      get email() {
        return " Jane@X.com ";
      }
    };
    const result = repo.coerce(data);
    assert.strictEqual(result.email, "jane@x.com");
    assert.strictEqual(data.email, " Jane@X.com ");
  }

  @test
  constructorNeedingData() {
    const repo = new Exposed(Demanding as any, ["uuid"]);
    const data = { label: "x" };
    assert.strictEqual(repo.coerce(data), data);
  }
}
