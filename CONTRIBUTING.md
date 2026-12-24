# Contributing

We welcome every contribution

## Run test locally

The tests of some packages need a service: LocalStack (`@webda/aws`), MongoDB, PostgreSQL, RabbitMQ (`@webda/amqp`),
Elasticsearch, and the Google Cloud Storage, Firestore and Pub/Sub emulators (`@webda/gcp`). The provided script starts
them with Docker, in the versions and on the ports the CI uses:

```
./localtest.sh        # start everything
./localtest.sh stop   # stop and remove everything
```

The Firestore and Pub/Sub emulators are started with `gcloud` (components `beta`, `cloud-firestore-emulator` and
`pubsub-emulator`, with a Java 25+ JRE), and skipped when it is not installed. The other packages need none of this.

## Pull request

To be merged a pull request must:

- build and pass tests
- follow conventional commits
- be approved by one maintainer

## Use your development version in other projects

You can use your development version with the `pnpm link` option

In the root of webda.io repository type

```
pnpm link --global
```

Then in your target project just type

```
pnpm link --global @webda/core
```

you can link any of the development package here

### Deployment of development version

Both `packager` and `docker` deployer manage the linked packages
As this is not a good practice to deploy/package development version,
you have to add a parameter in your deployment resources:

`includeLinkModules` must be set to `true` to be able to package the development version

## Release

To release a new version of the packages

```
pnpm run new-version
```
