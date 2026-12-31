# @webda/elasticsearch module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/elasticsearch)](https://www.npmjs.com/package/@webda/elasticsearch)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-elasticsearch -->

[![Webda Elasticsearch](https://i.ytimg.com/vi/DzUfm_uZUUg/hqdefault.jpg)](https://www.youtube.com/watch?v=DzUfm_uZUUg)
<!-- /webda-video -->

> Elasticsearch indexing service for Webda — automatically mirrors model saves to one or more Elasticsearch indices, with optional date-split partitioning and a `search()` API.

## When to use it

- You want full-text or aggregation queries on your Webda models without changing your primary store.
- You need time-series index partitioning (daily/monthly/yearly) for log or metric models.
- You want to search your models from your own services with the Elasticsearch query DSL, without writing the indexing glue.

## Install

```bash
pnpm add @webda/elasticsearch
```

## Configuration

```json
{
  "services": {
    "search": {
      "type": "Webda/ElasticSearchService",
      "client": {
        "node": "http://localhost:9200"
      },
      "indexes": {
        "posts": {
          "model": "MyApp/Post"
        },
        "events": {
          "model": "MyApp/Event",
          "dateSplit": {
            "frequency": "daily",
            "attribute": "createdAt"
          }
        }
      }
    }
  }
}
```

| Parameter                         | Type   | Default     | Required | Description                                                                                                          |
| --------------------------------- | ------ | ----------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| `client`                          | object | —           | Yes      | Elasticsearch `ClientOptions` passed directly to `@elastic/elasticsearch` Client constructor (e.g. `{ node, auth }`) |
| `indexes`                         | object | `{}`        | Yes      | Map of index name → index configuration                                                                              |
| `indexes.<n>.model`               | string | —           | Yes      | Fully qualified model name to index (e.g. `"MyApp/Post"`)                                                            |
| `indexes.<n>.dateSplit.frequency` | string | `"monthly"` | No       | Time-based index split: `yearly`, `monthly`, `weekly`, `daily`, or `hourly`                                          |
| `indexes.<n>.dateSplit.attribute` | string | —           | No       | Model attribute containing the date used for index partitioning                                                      |
| `maxSearchSize`                   | number | `1000`      | No       | Maximum number of hits returned by `search()`                                                                        |

The service registers no route: search the indexes from your code with `search(index, query, from?, context?)`, which
returns the hits loaded as instances of the index model, as the caller (the current context by default):

- a hit is kept only when the caller may read it, `canAct(context, "get", hit)` of the index model, the check of the
  model query operation; a model without permission check returns no hit;
- hits are filtered after Elasticsearch answers, so a page can hold fewer hits than asked for, and `from` counts the
  Elasticsearch hits. The model's `getPermissionQuery` is WebdaQL and is not sent to Elasticsearch: add the matching
  Elasticsearch filter to your query (for example the owner field) to avoid short pages.

:::warning
The index of a model also holds the objects of its subclasses, and a document does not hold the class of its object: every
hit is an instance of the index model. The `canAct` and the [`@Restrict`](../../docs/pages/Concepts/Models/Models.md#exposure) of a
subclass are **not applied**: `search` returns the objects of a restricted subclass to a caller that the `canAct` of the
index model allows. When a subclass is stricter than the index model, have the `canAct` of the index model refuse its
objects from their attributes, or index the other subclasses instead of their parent.
:::

`searchUnchecked(index, query, from?)` returns every hit without permission check, for trusted code only (jobs,
migrations), never with client input.

## Usage

```typescript fragment
import { Service } from "@webda/core";
import { Bean, Inject } from "@webda/core";
import { ElasticSearchService } from "@webda/elasticsearch";

@Bean
export class PostSearchService extends Service {
  @Inject("search")
  es: ElasticSearchService;

  async findPosts(query: string): Promise<Post[]> {
    // Returns the hits the current caller may read, loaded as instances of the index model
    return this.es.search<Post>("posts", {
      query: { match: { title: query } }
    });
  }
}

// Documents are indexed automatically when Post models are saved/updated/deleted
// via the Store event listener wired up in ElasticSearchService.resolve()
```

## Reference

- API reference: [webda.io/typedoc/elasticsearch](https://webda.io/typedoc/elasticsearch/)
- Source: [`packages/elasticsearch`](https://github.com/loopingz/webda.io/tree/main/packages/elasticsearch)
- Related: [`@webda/core`](../core) for the `Store` base class and model events; [`@webda/aws`](../aws) for `DynamoStore` as a primary store to pair with.

<!-- README_FOOTER -->

## Sponsors

<!--
Support this project by becoming a sponsor. Your logo will show up here with a link to your website. [Become a sponsor](mailto:sponsor@webda.io)
-->

Arize AI is a machine learning observability and model monitoring platform. It helps you visualize, monitor, and explain your machine learning models. [Learn more](https://arize.com)

[<img src="https://webda.io/img/sponsors/arize.svg" width="200">](https://arize.com)

Loopingz is a software development company that provides consulting and development services. [Learn more](https://loopingz.com)

[<img src="https://webda.io/img/sponsors/loopingz.png" width="200">](https://loopingz.com)

Tellae is an innovative consulting firm specialized in cities transportation issues. We provide our clients, both public and private, with solutions to support your strategic and operational decisions. [Learn more](https://tellae.fr)

[<img src="https://webda.io/img/sponsors/tellae.svg" width="200">](https://tellae.fr)
