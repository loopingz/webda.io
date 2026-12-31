# Static files

`Webda/ResourceService` serves a folder of the application over HTTP: the build of a single-page application, an
administration UI, a folder of downloads. It answers `GET <url>/<path of the file>`, and `GET <url>` with the index
file.

```json title="webda.config.json"
{
  "services": {
    "AdminUI": {
      "type": "Webda/ResourceService",
      "url": "/admin",
      "folder": "./admin/dist"
    }
  }
}
```

| Parameter           | Type    | Default                               | Description                                                                                         |
| ------------------- | ------- | ------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `url`               | string  | `"resources"`                         | Prefix of the routes                                                                                |
| `folder`            | string  | `"." + url`                           | Folder to serve, or a single file. A relative path is resolved from the application folder          |
| `index`             | string  | `"index.html"`                        | File answered for `<url>/`                                                                          |
| `indexFallback`     | boolean | `true`                                | Answer the index file for a path that is not a file: the routes of a single-page application        |
| `rootRedirect`      | boolean | `false`                               | Redirect `/` to `<url>/`                                                                            |
| `cacheControl`      | string  | `"public, max-age=31536000"`          | `Cache-Control` of the files                                                                        |
| `indexCacheControl` | string  | `"no-cache, no-store, must-revalidate"` | `Cache-Control` of the index file                                                                 |
| `allowHiddenFiles`  | boolean | `false`                               | Serve the files and folders whose name starts with a dot. They often hold secrets (`.env`, `.git`) |

- The default `cacheControl` keeps a file for a year in the browser and the proxies: serve files whose name changes
  with their content (the hashed assets of a bundler), or shorten it.
- `GET <url>` without its trailing slash is redirected to `<url>/`, so that the relative links of the index file
  resolve.
- A path that leaves the folder, also through a symbolic link, is refused (401). A dot file is answered 404 unless
  `allowHiddenFiles` is set.
- With `indexFallback`, a missing file is answered with the index file and a 200, not a 404: set it to `false` for a
  folder that is not a single-page application.
- The files are public: the service checks no permission. Serve private files with a
  [Binary](../../Concepts/Services/Binary.md) attribute of a model.
- The folder must exist when the application starts. Add it to the `files` of the `package.json` so that
  `webda package` and the container images include it.
