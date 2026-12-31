---
sidebar_label: "@webda/fs"
---

# fs

<!-- webda-video:webda-fs -->

[![Webda FS](https://i.ytimg.com/vi/ADxrJ1hvaPM/hqdefault.jpg)](https://www.youtube.com/watch?v=ADxrJ1hvaPM)
<!-- /webda-video -->

> Filesystem-backed Store, Binary, and Queue implementations for Webda — ideal for local development, testing, or single-instance deployments where you want persistence without an external database.

## When to use it

- You are developing or running unit tests locally and need a zero-config persistent store without spinning up a database.
- You need to store file uploads on local disk (e.g. a blog system or a small self-hosted app) using `FileBinary`.
- You want a file-backed queue (`FileQueue`) for sequential task processing in a single-process scenario.

## Install

```bash
pnpm add @webda/fs
```

## Configuration

```json
{
  "services": {
    "postStore": {
      "type": "Webda/FileStore",
      "models": ["MyApp/Post"],
      "folder": "./data/posts"
    },
    "uploads": {
      "type": "Webda/FileBinary",
      "folder": "./data/uploads",
      "maxSize": 10485760,
      "models": { "MyApp/Post": ["cover"] }
    },
    "fileQueue": {
      "type": "Webda/FileQueue",
      "folder": "./data/queue"
    }
  }
}
```

### FileStore parameters

| Parameter  | Type             | Default | Required | Description                                                                                                             |
| ---------- | ---------------- | ------- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `folder`   | string           | —       | Yes      | Directory where each model instance is stored as one `<key>.json` file (see below)                                      |
| `beautify` | string \| number | —       | No       | Indentation passed to `JSON.stringify` for the files written (e.g. `2` for pretty-print). Without it a file is one line |

A file holds the `@webda/serialize` envelope of the instance, not a plain object:
`{"$serializer": {...}, "value": {...}, "__type": "MyApp/Post"}`. The fields are under `value`, and `$serializer` keeps the
types (dates, sets, binaries...) needed to load it back. Read and write the files through the model API
(`Post.ref(uuid).get()`), not by hand.

### FileBinary parameters

| Parameter | Type   | Default    | Required | Description                                                                                                                                                                                                                                                                   |
| --------- | ------ | ---------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `folder`  | string | —          | Yes      | Directory where uploaded binaries are stored                                                                                                                                                                                                                                  |
| `maxSize` | number | `10485760` | No       | Largest content accepted by the upload route (`url`), in bytes (default 10 MB). An upload is also limited by `maxUploadSize` and by the `size` its challenge announced: the token is checked first, then the body is read up to that size and refused when it has another one |
| `url`     | string | —          | No       | URL prefix for direct-download links                                                                                                                                                                                                                                          |

## Usage

```typescript
import { Bean, Binary, CoreModel, Service } from "@webda/core";
import type { ReadOnly } from "@webda/models";

export class Post extends CoreModel {
  title: string;

  cover: Binary;
}

// In webda.config.json: configure FileStore (model storage) and FileBinary (uploads)
// Webda auto-wires them — no extra service code required.

// Programmatic usage
@Bean
export class PostService extends Service {
  async createPost(title: string): Promise<Post> {
    return Post.create({ title });
  }

  // A query returns read-only objects: getForUpdate() gives the editable form of one
  async listPosts(): Promise<ReadOnly<Post>[]> {
    return (await Post.query("")).results;
  }
}
```

## Reference

- API reference: see the auto-generated typedoc at `docs/pages/Modules/fs/`.
- Source: [`packages/fs`](https://github.com/loopingz/webda.io/tree/main/packages/fs)
- Related: [`@webda/aws`](https://github.com/loopingz/webda.io/tree/main/packages/aws) for `DynamoStore` and `S3Binary` as cloud-native replacements; [`@webda/mongo`](https://github.com/loopingz/webda.io/tree/main/packages/mongodb) for a MongoDB-backed store; [`@webda/core`](https://github.com/loopingz/webda.io/tree/main/packages/core) for the `Store`, `Binary`, and `Queue` base classes.
