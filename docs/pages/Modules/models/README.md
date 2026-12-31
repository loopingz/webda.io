---
sidebar_label: "@webda/models"
---
# models

<!-- webda-video:webda-models -->
[![Webda Models](https://i.ytimg.com/vi/-dOG46t-KZg/hqdefault.jpg)](https://www.youtube.com/watch?v=-dOG46t-KZg)
<!-- /webda-video -->

## @webda/models

The domain model layer for Webda applications. Provides the base `Model` and `UuidModel` classes, relationship types (`BelongTo`, `Contains`, `OneToMany`, `ManyToMany`), primary key definitions and lifecycle events. Model operations use the `@Operation` decorator of `@webda/core`.

### When to use it

Use `@webda/models` whenever you create a domain model — the first step in any Webda application. Models define your data schema, relationships, validation constraints, and actions. The framework generates REST endpoints, GraphQL types, and JSON Schemas automatically from your model definitions.

### Install

```bash
npm install @webda/models
```

### Quick start

```typescript fragment
import { Model, UuidModel, Contains, ManyToMany, RelateTo, WEBDA_PRIMARY_KEY } from "@webda/models";
import { Operation } from "@webda/core";
import type { Comment } from "./Comment";
import type { Tag } from "./Tag";

// Slug-keyed model
export class Post extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;

  /**
   * @minLength 5
   * @maxLength 200
   */
  title!: string;

  /** @minLength 5 @maxLength 250 @pattern ^[a-z0-9-]+$ */
  slug!: string;

  /** @minLength 10 */
  content!: string;

  status!: "draft" | "published" | "archived";
  viewCount!: number;
  createdAt!: Date;

  // Relationships
  author!: RelateTo<User>; // a BelongTo<User> would delete the posts with their author
  comments!: Contains<Comment>;
  tags!: ManyToMany<Tag>;

  // Custom action → PUT /posts/{slug}/publish
  @Operation()
  async publish(destination: "linkedin" | "twitter"): Promise<string> {
    return `${destination}_${this.slug}_${Date.now()}`;
  }
}

// UUID-keyed model (default primary key = uuid)
export class User extends UuidModel {
  username!: string;
  email!: string;
}
```

### Base classes

| Class | Primary key | Description |
|-------|-------------|-------------|
| `Model` | User-defined via `[WEBDA_PRIMARY_KEY]` | Base class for models with any primary key |
| `UuidModel` | `uuid` (auto-generated UUID v4) | Convenience base for UUID-keyed models |

### Relationship types

| Type | Description | Blog-system example |
|------|-------------|---------------------|
| `BelongTo<T>` | Link to the parent: deleting the parent deletes the model (`CASCADE` by default) | `Comment.post → Post` |
| `Contains<T>` | One-to-many (parent owns children) | `Post.comments → [Comment]` |
| `OneToMany<T, Owner, Field>` | One-to-many foreign key | `User.posts → [Post]` |
| `ManyToMany<T>` | Many-to-many via join table | `Post.tags ↔ [Tag]` via `PostTag` |
| `RelateTo<T>` / `ManyToOne<T>` | Many-to-one link without ownership | `Comment.author → User` |

### Primary keys

```typescript fragment
// Single field key
[WEBDA_PRIMARY_KEY] = ["slug"] as const;
```

```typescript fragment
// Composite key (join table pattern)
[WEBDA_PRIMARY_KEY] = ["follower", "following"] as const;

// Default (UuidModel) — no need to declare
// [WEBDA_PRIMARY_KEY] = ["uuid"] as const;
```

### Actions

```typescript fragment
import { Operation } from "@webda/core";

@Operation()
async publish(destination: "linkedin" | "twitter"): Promise<string> { /* ... */ }

@Operation()
static async login(email: string, password: string): Promise<boolean> { /* ... */ }
```

Instance operations become `PUT /<plural>/{key}/<method>` and static ones `PUT /<plural>/<method>` (e.g.
`PUT /posts/{slug}/publish`, `PUT /users/login`); `@Operation({ rest: { method, path } })` changes the method or the path.

### See also

- [Defining Models](https://github.com/loopingz/webda.io/tree/main/docs/pages/Modules/models/Defining-Models.md)
- [Relationships](https://github.com/loopingz/webda.io/tree/main/docs/pages/Modules/models/Relationships.md)
- [Lifecycle](https://github.com/loopingz/webda.io/tree/main/docs/pages/Modules/models/Lifecycle.md)
- [Actions](https://github.com/loopingz/webda.io/tree/main/docs/pages/Modules/models/Actions.md)
- [Permissions](https://github.com/loopingz/webda.io/tree/main/docs/pages/Modules/models/Permissions.md)
