# Binary

Services to handle binary files.

Available implementations: S3Binary, FileBinary, GoogleCloudStorage, AzureBlobBinary

These services are responsible for storing and retrieving binary files attached to CoreModel.

Like Stores they define where your data is stored but should barely be used directly.

The storage is optimized to avoid storing the same file multiple times. And it also includes a challenge system to avoid uploading files that are already stored in the system. Allowing users to prove they have the file without uploading it by providing two hashes of the file.

For direct URL-addressed stream read/write access (e.g. `s3://bucket/key`, `gs://bucket/key`) without model binding or deduplication hashes, see [Content Storage](./ContentStorage.md).

## Upload sequence

Attaching a binary to an attribute is a short handshake. The client never gets the server to trust a value it announced: for new content the server reads the bytes back and checks them before linking.

1. **Challenge** - `PUT /<plural>/{uuid}/<attribute>` with `{ hash, challenge, size?, name?, mimetype?, metadata? }`, where `hash` is the md5 of the content and `challenge` the md5 of `"WEBDA" + content`. The answer is `{ done, md5, url?, method?, headers? }`.
   - `done: true`: the content is already stored and the caller proved they have it (challenge matching a server-verified proof), the binary is attached at once with the size of the stored object. Nothing else to do.
   - otherwise `url` is a presigned URL for a direct upload. S3Binary and the GCS Storage also record a pending marker for the upload.
2. **PUT** - the client uploads the bytes to `url` with the returned `method` and `headers` (including `Content-MD5` set to `md5`).
3. **Complete** - `POST /<plural>/{uuid}/<attribute>/complete/{hash}`. The server streams the stored object, checks that md5(bytes) equals `hash` and that md5(`"WEBDA"` + bytes) equals the announced challenge, writes the `vproof_` proof and only then attaches the binary. Without a successful `complete` nothing is linked. `complete` is a no-op when the hash is already linked, and answers `404` when no pending upload exists, `412` when the uploaded object is not there yet (the pending marker stays so the client can retry) and `400` when the size exceeds `maxUploadSize` or the bytes do not match the announced hash or challenge (the pending marker and the unused data are then removed).

The `complete` route is a regular Behavior action: it goes through the model permissions as `<attribute>.complete`, like `<attribute>.attach` or `<attribute>.delete`.

FileBinary uploads through the server, so it attaches right after its own upload; its `complete` resolves once the binary is linked and answers `412` otherwise. Its challenge stores nothing: the folder of a hash is created by the upload, with the content it verified, and content uploaded for an object that was deleted meanwhile is removed when nothing else uses it.

The GCS Storage signs the upload with the announced `Content-MD5` and proof, so the bucket only accepts the announced bytes. Its `complete` reads the metadata of the stored object and attaches it when it carries the announced proof, the announced hash and a size within `maxUploadSize`; it answers `400` otherwise and forgets the announcement. The size is checked again when an existing content is attached. The announcements are kept under `<prefix>/_pending/`: an object lifecycle rule on that prefix removes the ones that are never completed.

A content that GCS received but that was refused, or never completed, stays in the bucket as `<prefix>/<hash>/data`, without any other object under `<prefix>/<hash>/`: removing it during the request could take it from an object that is being attached to it. This storage is the known cost, nothing sweeps it. Do not set a lifecycle rule on the age of the whole `<prefix>/`: a rule does not see the usage markers and would delete the contents in use. To reclaim the space, stop the uploads, then delete the `data` objects that have no other object beside them.

A pending S3 upload that is never completed is swept after `pendingTimeout` seconds: the marker, and the uploaded data when nothing else uses it.

### Metadata

`Binary<T>` and `Binaries<T>` take the type of the `metadata` stored with each file. A client sends them with the
challenge or sets them later (the `setMetadata` action of the attribute), and an upload that sends none stores `{}`: declare the
attributes of `T` optional (`Binary<{ width?: number; height?: number }>`) unless your application refuses the uploads
that leave them out. With required attributes the output schema of the model requires what such an object does not have,
and the operations that answer it fail when `operationOutputValidation` is on.

### Parameters

| Parameter        | Default    | Description                                                                                                                                                                                                                                                                                            |
| ---------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxUploadSize`  | `"100 MB"` | Maximum size of a direct upload, in bytes or as a size (`"2 GB"`). The challenge must announce a finite, non-negative `size` no larger than the limit. S3Binary signs the URL with that `ContentLength` and checks the stored size on dedup; FileBinary stops reading an upload at the announced size. |
| `maxBinaries`    | `100`      | Maximum number of binaries of a `Binaries` attribute that does not declare its own.                                                                                                                                                                                                                    |
| `urlExpiry`      | `30`       | Lifetime, in seconds, of the presigned URLs.                                                                                                                                                                                                                                                           |
| `pendingTimeout` | `86400`    | S3Binary only: seconds before a pending upload is swept.                                                                                                                                                                                                                                               |

The parameters of `Webda/Binary`, that every binary service has:

<!-- webda-parameters: core Webda/Binary -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `maxBinaries` | number | `100` | Maximum number of binaries a collection attribute (`Binaries`) holds, when the attribute of the model does not declare its own with `@maxItems` |
| `maxFileSize` | string \| number | `"10 MB"` | Define the maximum filesize to accept as direct upload (in bytes, or a size string like `"10M"` / `"10 MB"`) |
| `maxUploadSize` | string \| number | `"100 MB"` | Maximum size accepted for a direct-to-bucket upload (in bytes, or a size string like `"2 GB"`): the challenge must then announce a `size` within it |
| `models` | object | `{"*":["*"]}` | Define the map of models * indicates all models |
| `urlExpiry` | number | `30` | Lifetime in seconds of the signed URLs |

<!-- /webda-parameters -->

### Number of binaries in a collection

A `Binaries` attribute holds a limited number of items. Declare it on the attribute of the model with `@maxItems`; an
attribute without it has the `maxBinaries` of its service:

```ts
import type { Binaries } from "@webda/core";
import { UuidModel } from "@webda/models";

class Post extends UuidModel {
  /**
   * @maxItems 20
   */
  images: Binaries;
}
```

A new binary on a full attribute is refused with `400`, before its content is stored or an upload address is signed.
A binary the attribute already holds is still acknowledged. The count is read without a lock: concurrent uploads on the
same object can exceed the limit by the number of requests in flight.

### Events

`Binary.UploadSuccess` is emitted once for each newly linked item, whatever the path (server upload, challenge dedup or `complete`), with `{ object, service, target }`. Linking a hash that is already attached to the attribute does not emit it again. For an attribute declared as a `Binaries` collection (or any `BinariesImpl` subclass) the event fires per item.

## Downloads

The content type and the file name of a binary are chosen by its uploader. A binary is therefore always served as a
download, never as a document of the application:

- a service with download links (S3Binary, GCS Storage, Azure, `FileBinary` with `url`) redirects to a signed link,
  which sets `Content-Disposition: attachment` and the content type;
- otherwise the framework streams the content itself, with `Content-Disposition: attachment` and the stored file name
  (RFC 6266, with an ASCII fallback), `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: default-src 'none'; sandbox`. There is no `Content-Length`: the response is chunked, and
  cut when the content cannot be read to its end.

The content type is normalised when a binary is uploaded or announced: `video/webm;codecs=vp8,opus` is stored as
`video/webm; codecs="vp8,opus"`, and a parameter that cannot be parsed is dropped. One without a valid `type/subtype` is
refused with a 400; when it is already stored, the binary is sent as `application/octet-stream`.

`streamBinary(context, { mimetype, name }, content)` from `@webda/core` sends a stored binary this way from an operation
of yours, and `binaryDownloadHeaders({ mimetype, name })` only builds the headers.

The size stored with a binary is the one of its content, whatever the client announced.

## Deleting a model

Deleting a model deletes its binaries (the repository `Delete`/`Deleted` hooks run the cascade). A stored hash shared by several models is kept until its last usage is removed.

An object can start to use a content while its last usage is removed. The GCS Storage and AzureBlobBinary attach it by writing the usage marker, then updating the metadata of the data (`usedAt`, `webdaused`), and delete the data only if it has not changed since it was read without any marker. The removal also reads the attribute again: a content removed from an attribute and attached to it at the same time keeps its usage marker. FileBinary does the same within one process: do not share its folder between processes.

S3Binary does not have this protection. S3 can make a deletion depend on the `ETag` of the object, but this value follows the content: attaching the same content does not change it. A content attached at the moment its last usage is removed can disappear from the bucket. Enable [versioning on the bucket](../../Modules/aws/S3Binary.md#versioning) so that it can be restored.

`complete` stores the upload again when the object links a content that is missing from the bucket.

## Migration

Proofs of possession are now stored as `vproof_<challenge>` markers next to the data, and only the server writes them, from a challenge it computed from bytes it read: on `complete`, on its own uploads (`store`, FileBinary uploads). Only `vproof_` markers are accepted for dedup.

Markers written by earlier versions (`proof_<challenge>`, the older `_<challenge>` for FileBinary and `challenge_<challenge>` for S3Binary) came from values announced by the client and are ignored: they neither attach a binary nor count as usages. A holder of such content goes through the upload sequence once (challenge, PUT, `complete`), which writes the `vproof_` marker; later challenges for the same content dedup again. Legacy markers are removed with the data when its last usage goes.

Hashes and challenges are lower-case hexadecimal: the server normalises them, so an upper-case value names the same content.

Deleting a model removes only that model's usage markers: deduplicated data shared with other models (and its proofs) is removed once no usage and no pending upload remain.

S3Binary and GCS Storage usage markers now name the model: `@<model>_<attribute>_<uuid>`, each part encoded so `_` only separates parts (FileBinary already wrote `<model>_<attribute>_<uuid>`). Markers written by earlier versions (`<attribute>_<uuid>`, the model only in their metadata) still count as usages and need no migration: deleting an object removes such a marker only when its stored model (`x-amz-meta-store` on S3, `webdaModel` on GCS) is the object's model.

## Map

Binary services define who is responsible for what fields of your CoreModel. With the `models` parameter, you can define which fields of which models can store binaries (`*` for every model or every attribute, the default is `{ "*": ["*"] }`).

```javascript title="webda.config.json"
"models": {
	"MyApp/User": ["s3images"]
}
```

The above configuration will allow a user to link a binary to a user on the field s3images.

## S3Binary

To configure just add the parameter bucket

See [S3Binary configuration](../../Modules/aws/S3Binary.md).

## FileBinary

To configure just add the parameter folder
