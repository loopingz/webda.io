import { suite, test } from "@webda/test";
import * as assert from "assert";
import { UuidModel } from "./model.model.js";
import {
  ModelTypeResolver,
  acceptedTypes,
  belongsToModel,
  getTypeResolver,
  replaceModel,
  resolveStoredType,
  setTypeResolver,
  useTypeResolver
} from "./types-resolver.js";

/**
 * Stamp the runtime Metadata Application.setModelMetadata sets (Subclasses resolved to classes, direct only)
 * @param clazz - the class
 * @param Identifier - its identifier
 * @param Subclasses - its direct subclasses
 * @param Aliases - its @WebdaAlias names
 */
function stamp(clazz: any, Identifier: string, Subclasses: any[] = [], Aliases: string[] = []): void {
  clazz.Metadata = { Identifier, Subclasses, Aliases, PrimaryKey: ["uuid"] };
}

class Base extends UuidModel {}
class FwUser extends Base {}
class AppUser extends FwUser {}
class FwIdent extends Base {}
class Transaction extends Base {}
class Card extends Transaction {}
class Fee extends Card {}
class Extra extends Transaction {}
class ItemA extends Base {}
class ItemB extends Base {}
class Gadget extends Base {}
class Gizmo extends Base {}
class Keyed extends Base {}
// The Webda 3 base model, outside the Base hierarchy
class V3CoreModel extends UuidModel {}
stamp(FwUser, "Webda/User", [AppUser]);
stamp(AppUser, "MyApp/User");
stamp(FwIdent, "Webda/Ident");
stamp(Transaction, "MyApp/Transaction", [Card], ["Legacy/Payment", "MyApp/Payment"]);
stamp(Card, "MyApp/Card", [Fee]);
stamp(Fee, "MyApp/Fee");
// Extra extends Transaction but its parent metadata does not list it
stamp(Extra, "MyApp/Extra");
stamp(ItemA, "MyApp/Item");
stamp(ItemB, "MyApp/ITEM");
stamp(Gadget, "MyApp/Gadget", [], ["Shared/Widget"]);
stamp(Gizmo, "MyApp/Gizmo", [], ["Shared/Widget"]);
stamp(Keyed, "MyApp/Keyed");
stamp(V3CoreModel, "Webda/CoreModel");

const MODELS: Record<string, any> = {
  "Webda/User": FwUser,
  "MyApp/User": AppUser,
  "Webda/Ident": FwIdent,
  "MyApp/Transaction": Transaction,
  "MyApp/Card": Card,
  "MyApp/Fee": Fee,
  "MyApp/Extra": Extra,
  "MyApp/Item": ItemA,
  "MyApp/ITEM": ItemB,
  "MyApp/Gadget": Gadget,
  "MyApp/Gizmo": Gizmo,
  "MyApp/Keyed": Keyed,
  // A map key that is not the class identifier is an extra exact name
  "Legacy/Key": Keyed
};

@suite
class ModelTypeResolverTest {
  resolver = new ModelTypeResolver(MODELS, { namespace: "MyApp" });

  @test
  exactIdentifierIsCurrent() {
    assert.deepStrictEqual(this.resolver.resolve("MyApp/User"), {
      status: "current",
      model: AppUser,
      identifier: "MyApp/User"
    });
  }

  @test
  legacyForms() {
    const cases: [string, any][] = [
      ["User", AppUser],
      ["user", AppUser],
      ["webda/user", FwUser],
      ["WEBDA/USER", FwUser],
      ["Ident", FwIdent],
      ["ident", FwIdent],
      ["myapp/transaction", Transaction],
      ["Transaction", Transaction],
      ["Legacy/Payment", Transaction],
      ["legacy/payment", Transaction],
      // The short name of a renamed model
      ["Payment", Transaction],
      ["fee", Fee],
      ["Legacy/Key", Keyed]
    ];
    for (const [stored, model] of cases) {
      const resolution = this.resolver.resolve(stored);
      assert.strictEqual(resolution.status, "legacy", stored);
      assert.strictEqual(resolution.model, model, stored);
      assert.strictEqual(resolution.identifier, model.Metadata.Identifier, stored);
    }
  }

  @test
  ambiguousIsNeverGuessed() {
    const items = { status: "ambiguous", candidates: ["MyApp/ITEM", "MyApp/Item"] };
    assert.deepStrictEqual(this.resolver.resolve("myapp/item"), items);
    assert.deepStrictEqual(this.resolver.resolve("item"), items);
    assert.deepStrictEqual(this.resolver.resolve("Shared/Widget"), {
      status: "ambiguous",
      candidates: ["MyApp/Gadget", "MyApp/Gizmo"]
    });
    assert.strictEqual(this.resolver.resolveStoredType("shared/widget"), undefined);
    // The exact identifier still wins
    assert.strictEqual(this.resolver.resolveStoredType("MyApp/Item"), ItemA);
  }

  @test
  unknownTypes() {
    for (const stored of ["Gone/Thing", "Thing", ""]) {
      assert.deepStrictEqual(this.resolver.resolve(stored), { status: "unknown" }, stored);
    }
  }

  @test
  acceptedTypesCoverTransitiveSubclasses() {
    assert.deepStrictEqual(this.resolver.acceptedTypes(Transaction), [
      "MyApp/Transaction",
      "Transaction",
      "myapp/transaction",
      "transaction",
      "Legacy/Payment",
      "Payment",
      "legacy/payment",
      "payment",
      "MyApp/Payment",
      "myapp/payment",
      "MyApp/Card",
      "Card",
      "myapp/card",
      "card",
      "MyApp/Fee",
      "Fee",
      "myapp/fee",
      "fee",
      "MyApp/Extra",
      "Extra",
      "myapp/extra",
      "extra"
    ]);
    // "User" and "user" resolve to the application model, not to the framework one
    assert.deepStrictEqual(this.resolver.acceptedTypes(FwUser), [
      "Webda/User",
      "webda/user",
      "MyApp/User",
      "User",
      "myapp/user",
      "user"
    ]);
    assert.deepStrictEqual(this.resolver.acceptedTypes(AppUser), [
      "MyApp/User",
      "User",
      "myapp/user",
      "user",
      "Webda/User",
      "webda/user"
    ]);
  }

  @test
  identifiersOfIsTransitive() {
    assert.deepStrictEqual(this.resolver.identifiersOf(Transaction), [
      "MyApp/Transaction",
      "MyApp/Card",
      "MyApp/Fee",
      "MyApp/Extra"
    ]);
  }

  @test
  belongsToModel() {
    const r = this.resolver;
    assert.strictEqual(r.belongsToModel(Transaction, "fee"), true);
    assert.strictEqual(r.belongsToModel(Transaction, "MyApp/Extra"), true);
    assert.strictEqual(r.belongsToModel(Transaction, "User"), false);
    assert.strictEqual(r.belongsToModel(Card, "MyApp/Transaction"), false);
    assert.strictEqual(r.belongsToModel(Transaction, "Gone/Thing"), false);
    assert.strictEqual(r.belongsToModel(Transaction, "item"), false);
    // Untyped rows belong to the table root and its ancestors
    assert.strictEqual(r.belongsToModel(Transaction, undefined, Transaction), true);
    assert.strictEqual(r.belongsToModel(Base, undefined, Transaction), true);
    assert.strictEqual(r.belongsToModel(Card, undefined, Transaction), false);
    // Without a known table root, untyped rows stay visible (repositories built outside a store)
    assert.strictEqual(r.belongsToModel(Card, undefined), true);
  }

  @test
  ancestorTypedRowsBelongLikeUntypedRows() {
    const r = this.resolver;
    // A row typed as a strict ancestor of the table root belongs to the root and the root's ancestors
    assert.strictEqual(r.belongsToModel(AppUser, "webda/user", AppUser), true);
    assert.strictEqual(r.belongsToModel(AppUser, "Webda/User", AppUser), true);
    assert.strictEqual(r.belongsToModel(FwUser, "Webda/User", AppUser), true);
    assert.strictEqual(r.belongsToModel(FwIdent, "Webda/User", AppUser), false);
    assert.strictEqual(r.belongsToModel(Card, "MyApp/Transaction", Card), true);
    assert.strictEqual(r.belongsToModel(Transaction, "payment", Card), true);
    // Not to a subclass of the root, nor to an unrelated model
    assert.strictEqual(r.belongsToModel(Fee, "MyApp/Transaction", Card), false);
    assert.strictEqual(r.belongsToModel(Extra, "MyApp/Transaction", Card), false);
    // Without a known table root, the type alone decides: the application user replaces the framework one
    assert.strictEqual(r.belongsToModel(Card, "MyApp/Transaction"), false);
    assert.strictEqual(r.belongsToModel(AppUser, "Webda/User"), true);
  }

  @test
  hierarchyResolverIsExactOnly() {
    const r = ModelTypeResolver.forHierarchy(Transaction);
    assert.strictEqual(r.exactOnly, true);
    assert.strictEqual(r.resolveStoredType("MyApp/Fee"), Fee);
    assert.strictEqual(r.resolveStoredType("Transaction"), undefined);
    assert.strictEqual(r.resolveStoredType("MyApp/User"), undefined);
    assert.deepStrictEqual(r.acceptedTypes(Transaction), ["MyApp/Transaction", "MyApp/Card", "MyApp/Fee"]);
  }

  @test
  hierarchyResolverOfNothingKnowsNothing() {
    const none = ModelTypeResolver.forHierarchy(undefined as any);
    assert.strictEqual(none.exactOnly, true);
    assert.strictEqual(none.resolveStoredType("MyApp/Fee"), undefined);
    // A model without Metadata has no identifier to accept
    class Plain extends UuidModel {}
    const plain = ModelTypeResolver.forHierarchy(Plain as any);
    assert.strictEqual(plain.knows(Plain as any), false);
    assert.deepStrictEqual(plain.identifiersOf(Plain as any), []);
    assert.deepStrictEqual(plain.acceptedTypes(Plain as any), []);
  }

  @test
  listOfClassesIndexesTheirOwnIdentifiers() {
    // A subclass without its own Metadata does not inherit its parent's identifier: it is skipped
    class Bare extends Card {}
    const r = new ModelTypeResolver([Transaction, Card, Bare, undefined] as any[]);
    assert.strictEqual(r.namespace, "Webda");
    assert.strictEqual(r.resolveStoredType("MyApp/Card"), Card);
    assert.strictEqual(r.getIdentifier(Transaction), "MyApp/Transaction");
    assert.strictEqual(r.knows(Bare), false);
    assert.strictEqual(r.knows(Fee), false);
  }

  @test
  mapKeyNamesAClassWithoutMetadata() {
    class Bare extends Base {}
    const r = new ModelTypeResolver({ "Legacy/Bare": Bare, "Legacy/Missing": undefined });
    assert.strictEqual(r.getIdentifier(Bare), "Legacy/Bare");
    assert.strictEqual(r.resolveStoredType("Legacy/Bare"), Bare);
    assert.strictEqual(r.resolveStoredType("legacy/bare"), Bare);
    assert.strictEqual(r.resolveStoredType("Legacy/Missing"), undefined);
  }

  @test
  subclassesNamedByIdentifier() {
    // Subclasses may be listed by identifier; a name the resolver does not know is ignored
    class Parent extends Base {}
    class Child extends Parent {}
    stamp(Parent, "MyApp/Parent", ["MyApp/Child", "MyApp/Missing"]);
    stamp(Child, "MyApp/Child");
    const r = new ModelTypeResolver({ "MyApp/Parent": Parent, "MyApp/Child": Child });
    assert.deepStrictEqual(r.family(Parent), [Parent, Child]);
    assert.deepStrictEqual(r.identifiersOf(Parent), ["MyApp/Parent", "MyApp/Child"]);
  }

  @test
  subclassesOutsideTheResolver() {
    // Listed subclasses the resolver does not index: their own identifier is a filter value, not an accepted type
    class Root extends Base {}
    class Outsider extends Root {}
    class Inherits extends Root {}
    class Loose {}
    stamp(Root, "MyApp/Root", [Outsider, Inherits, Loose]);
    stamp(Outsider, "Other/Outsider");
    const r = new ModelTypeResolver({ "MyApp/Root": Root }, { namespace: "MyApp" });
    assert.deepStrictEqual(r.family(Root), [Root, Outsider, Inherits, Loose]);
    // Inherits shares the identifier of Root, Loose has none
    assert.deepStrictEqual(r.identifiersOf(Root), ["MyApp/Root", "Other/Outsider"]);
    const accepted = r.acceptedTypes(Root);
    assert.deepStrictEqual(accepted, ["MyApp/Root", "Root", "myapp/root", "root"]);
    // Cached
    assert.strictEqual(r.acceptedTypes(Root), accepted);
  }
}

@suite
class TypeResolverRegistryTest {
  afterEach() {
    setTypeResolver(undefined);
  }

  @test
  installedResolverServesItsModels() {
    setTypeResolver(undefined);
    assert.strictEqual(useTypeResolver(), undefined);
    const installed = new ModelTypeResolver(MODELS, { namespace: "MyApp" });
    setTypeResolver(installed);
    assert.strictEqual(useTypeResolver(), installed);
    assert.strictEqual(getTypeResolver(), installed);
    assert.strictEqual(getTypeResolver(Transaction), installed);
    assert.strictEqual(resolveStoredType("Payment"), Transaction);
    assert.ok(acceptedTypes(Card).includes("card"));
    assert.strictEqual(belongsToModel(Card, "fee"), true);
  }

  @test
  unknownModelsFallBackToTheirHierarchy() {
    class Loose extends UuidModel {}
    stamp(Loose, "Other/Loose");
    setTypeResolver(new ModelTypeResolver(MODELS, { namespace: "MyApp" }));
    const resolver = getTypeResolver(Loose);
    assert.notStrictEqual(resolver, useTypeResolver());
    assert.strictEqual(resolver.resolveStoredType("Other/Loose"), Loose);
    assert.deepStrictEqual(acceptedTypes(Loose), ["Other/Loose"]);
  }

  @test
  nothingInstalledNoModelResolvesNothing() {
    setTypeResolver(undefined);
    const resolver = getTypeResolver();
    assert.strictEqual(resolver.exactOnly, true);
    assert.strictEqual(getTypeResolver(), resolver);
    assert.strictEqual(resolveStoredType("MyApp/User"), undefined);
  }

  @test
  webda3CoreModelRowsBelongToAnyTableRoot() {
    const r = new ModelTypeResolver(
      { "MyApp/Keyed": Keyed, "Webda/Ident": FwIdent, "Webda/CoreModel": V3CoreModel },
      {
        namespace: "MyApp"
      }
    );
    // `CoreModel` (Webda 3) resolves to Webda/CoreModel: its rows belong to the table root like untyped rows
    assert.strictEqual(r.isTableRootAncestor(Keyed, V3CoreModel), true);
    assert.strictEqual(r.isTableRootAncestor(Keyed, Keyed), false);
    assert.strictEqual(r.isTableRootAncestor(Keyed, FwIdent), false);
    assert.strictEqual(r.belongsToModel(Keyed, "CoreModel", Keyed), true);
    assert.strictEqual(r.belongsToModel(Keyed, "webda/coremodel", Keyed), true);
    assert.strictEqual(r.belongsToModel(FwIdent, "CoreModel", Keyed), false);
    // Without a known table root, the type alone decides
    assert.strictEqual(r.belongsToModel(Keyed, "CoreModel"), false);
    // Unregistered models fall back to their own Metadata.Identifier
    class UnregisteredV3CoreModel extends Base {}
    stamp(UnregisteredV3CoreModel, "Webda/CoreModel");
    class UnregisteredBare extends Base {}
    assert.strictEqual(r.isTableRootAncestor(Keyed, UnregisteredV3CoreModel), true);
    assert.strictEqual(r.isTableRootAncestor(Keyed, UnregisteredBare), false);
  }

  @test
  modelUsedInPlaceOfAFrameworkOne() {
    class Middle extends FwIdent {}
    class Login extends Middle {}
    class Ordinary extends FwIdent {}
    stamp(Middle, "MyApp/Middle", [Login]);
    stamp(Login, "MyApp/Login");
    stamp(Ordinary, "MyApp/Ordinary");
    const r = new ModelTypeResolver(
      {
        "Webda/User": FwUser,
        "MyApp/User": AppUser,
        "Webda/Ident": FwIdent,
        "MyApp/Middle": Middle,
        "MyApp/Login": Login,
        "MyApp/Ordinary": Ordinary
      },
      { namespace: "MyApp" }
    );
    // By name: `User` is the one of the application
    assert.deepStrictEqual(r.replacedModels(AppUser), [FwUser]);
    assert.deepStrictEqual(r.identifiersOf(AppUser), ["MyApp/User", "Webda/User"]);
    assert.ok(r.acceptedTypes(AppUser).includes("webda/user"));
    assert.strictEqual(r.belongsToModel(AppUser, "Webda/User", FwUser), true);
    assert.strictEqual(r.belongsToModel(AppUser, undefined, FwUser), true);
    // By configuration
    assert.strictEqual(r.belongsToModel(Login, "Webda/Ident"), false);
    replaceModel(Login, FwIdent);
    assert.deepStrictEqual(r.replacedModels(Login), [Middle, FwIdent]);
    assert.strictEqual(r.belongsToModel(Login, "Webda/Ident", FwIdent), true);
    assert.strictEqual(r.belongsToModel(Login, "MyApp/Middle"), true);
    assert.strictEqual(r.belongsToModel(Login, "MyApp/Ordinary"), false, "a sibling stays out");
    // An ordinary subclass does not reach the records of its parent, nor does a model replace an unrelated one
    assert.strictEqual(r.belongsToModel(Ordinary, "Webda/Ident", FwIdent), false);
    replaceModel(Ordinary, FwUser);
    assert.deepStrictEqual(r.replacedModels(Ordinary), []);
    assert.deepStrictEqual(r.replacedModels(FwUser), []);
  }

  @test
  typesTellingNoModel() {
    const r = new ModelTypeResolver({ "MyApp/Keyed": Keyed, "Webda/CoreModel": V3CoreModel });
    for (const resolver of [r, new ModelTypeResolver(MODELS, { namespace: "MyApp" })]) {
      for (const type of [undefined, null, "", "Webda/CoreModel", "CoreModel", "coremodel"]) {
        assert.strictEqual(resolver.isUndetermined(type), true, String(type));
      }
      assert.strictEqual(resolver.isUndetermined("MyApp/Keyed"), false);
      assert.strictEqual(resolver.isUndetermined("Gone/Model"), false);
    }
  }
}
