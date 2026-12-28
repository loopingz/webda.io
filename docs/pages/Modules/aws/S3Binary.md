# S3Binary

The S3 Binary allows you to upload directly to your S3 bucket and download directly from it by issuing a `302` redirection.

To be able to use it in a webapp application you need to configure S3 CORS

## AWS S3 CORS Configuration

This is an extract from [AWS Documentation](https://docs.aws.amazon.com/AmazonS3/latest/userguide/ManageCorsUsing.html#cors-example-1)

```js
[
  {
    AllowedHeaders: ["*"],
    AllowedMethods: ["PUT", "GET"],
    AllowedOrigins: ["https://mywebsite"],
    ExposeHeaders: []
  }
];
```

## Versioning

An object can start to use a content at the moment its last usage is removed, and S3 has no condition that lets the
service refuse this deletion. Enable versioning on the bucket: the service deletes without naming a version, so S3 only
adds a delete marker and keeps the content.

```bash
aws s3api put-bucket-versioning --bucket my-bucket --versioning-configuration Status=Enabled
```

Versioning does not prevent the deletion, it makes it reversible: the content answers `404` until you remove its delete
marker.

```bash
aws s3api list-object-versions --bucket my-bucket --prefix "<prefix>/<hash>/data"
aws s3api delete-object --bucket my-bucket --key "<prefix>/<hash>/data" --version-id "<id of the delete marker>"
```

The deleted contents are billed until they expire. Add a lifecycle rule on the noncurrent versions, with a delay that
leaves you the time to notice a missing content. It never removes the current version of a content in use:

```json
{
  "Rules": [
    {
      "ID": "expire-deleted-binaries",
      "Status": "Enabled",
      "Filter": { "Prefix": "" },
      "NoncurrentVersionExpiration": { "NoncurrentDays": 30 },
      "Expiration": { "ExpiredObjectDeleteMarker": true }
    }
  ]
}
```

```bash
aws s3api put-bucket-lifecycle-configuration --bucket my-bucket --lifecycle-configuration file://lifecycle.json
```

This command replaces the existing lifecycle rules of the bucket: add the rule to them.
