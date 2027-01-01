---
sidebar_position: 2
---

# Concepts

<!-- webda-video:webda-concepts -->

[![Webda core concepts](https://i.ytimg.com/vi/zYNQfLgsvn0/hqdefault.jpg)](https://www.youtube.com/watch?v=zYNQfLgsvn0)
<!-- /webda-video -->

Webda is a domain driven framework.

It means you should mainly focus on creating your business models.
Most business logic should be implemented in your models — directly as `@Action` methods, or grouped into reusable [Behaviors](./Models/Behaviors.md) attached as model attributes.

Services exist to implement generic features:

- Store your models: Store, DynamoDB, MongoDB, Postgresql, Firestore, Memory, File
- Store your binaries: BinaryService, FileBinary, S3Binary, GCPStorage
- Expose your models: DomainService (REST through RESTOperationsTransport), GraphQLService
- Authenticate: Authentication and its providers (`@webda/auth`), OAuthServer (`@webda/oauth`)
- Secure: Hawk, built-in sanitizer

You usually have needs for a few additional services that are unrelated to business models like integration with third parties.
To tackle this, create your Service or Bean.
A Service is designed to be reusable, where a Bean is a singleton in your application and not designed to be reused elsewhere.

Although there are other mechanisms we recommend using the annotations within the app to declare: @Bean, @Route, @Operation, @Action

Webda relies on Services (or Beans), they can expose some Routes.

The configuration system relies on JSON files: `webda.config.json`, it can be seen as the `applicationContext.xml` of Spring framework.

The framework also simplifies the deployment with built-in support for AWS Lambda, Containers, local debug.

## Under the hood

Webda on compilation will produce a `webda.module.json` file, it analyzes your code to get the relationship between your models, the hierarchy of models, the structure of the models (JSON Schemas)

The framework at runtime read this reflective data to expose smartly its logic.

## Services

### Parameters

The service will be injected with parameters based on this expression

```js
{...app.parameters, ...deployment.parameters, ...service.parameters, ...deployment.service.parameters}
```

It allows you to share parameters with all services by defining them in the `parameters` section of `webda.config.json`
A deployment can then decide to override this parameters allowing you to override for example the `website` parameter to your specific deployment value.

## Routes

After all webda is there to create API, a Service can manage a route by using the `@Route` annotation.

If the Service is not designed to be extend of reused the `@Route` annotation is the simplest way

```ts fragment title="src/myservice.ts"

    @Route("/myroute", ["GET"])
    myHandler(context: WebContext) {
        // Do something
    }
```

If you plan to reuse your component, it might be a good idea to make its routes configurable to avoid any conflicts.

```ts title="src/myservice.ts"
import { Service, ServiceParameters, type WebContext } from "@webda/core";

class MyServiceParameters extends ServiceParameters {
    /**
     * @default "/myroute"
     */
    url: string;
}

class MyService<T extends MyServiceParameters = MyServiceParameters> extends Service<T> {
    resolve(): this {
        super.resolve();
        this.addRoute(this.parameters.url, ["GET"], this.myHandler);
        return this;
    }

    async myHandler(context: WebContext): Promise<void> {
        context.write({ status: "ok" });
    }
}
```

### Retrieve parameters

Within a service, you retrieve its parameters by calling the `this.parameters` property.

## Deployment

So you have a Application that works and is ready to deploy, the Deployment is a unit of Deployers that will lift your Application and deploy it to Kubernetes, Docker, Lambda.

A `Deployer` will create the Docker image and push it, or create the `.zip` to send to Lambda

## Application

This is your whole application including the `package.json` and the `webda.config.json`, so it is a group of `Services` and `Modules` defining your global application.

## Modules

You can create a module to share some behavior between different application by defining a `webda.module.json`

On startup, Webda reads the `webda.module.json` of the packages that the `package.json` of the application declares as dependencies, and of their own dependencies, and builds its map of available service types from them. A module present in `node_modules` without being a declared dependency is not loaded. A packaged application reads the list written at build time and does not scan.

### Commands

You add your custom command to the `webda` command by decorating a service method with `@Command`
