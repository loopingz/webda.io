# CORS

Any service can implement `RequestFilter` and will be called for every request, or `CORSFilter` to accept the origins:

```typescript
/** @WebdaModda */
export class OfficeFilter extends Service implements RequestFilter {
  async checkRequest(context: WebContext, type: "AUTH"): Promise<boolean> {
    return context.getHttpContext().getClientIp().startsWith("10.");
  }
}
```

`webdac build` records both in `webda.module.json`, and the application registers the service: do not call
`registerRequestFilter(this)`. A class extending a filter, of a package too, is the same filter:
`class MyHawk extends HawkService {}` refuses what `HawkService` refuses.

## Redefining `checkRequest()`

`checkRequest()` answers for the requests (`"AUTH"`) and for the origins (`"CORS"`). A class that redefines it declares which
ones it answers for:

| The class, extending a filter of both                    | Requests        | Origins             |
| -------------------------------------------------------- | --------------- | ------------------- |
| does not redefine `checkRequest()`                       | yes             | yes                 |
| redefines it with `implements RequestFilter, CORSFilter` | yes             | yes                 |
| redefines it with `implements RequestFilter`             | yes             | no                  |
| redefines it and declares nothing                        | yes             | no, the build warns |
| redefines it with `implements CORSFilter`                | the build fails | the build fails     |

To disable a filter, remove it from `getCapabilities()`.

A service with a `checkRequest()` that declares no filter, and does not register itself before the end of its `init()`, would
protect nothing: the build warns and the application does not start.

## Soft vote

The method `checkRequest(context: Context) : Promise<boolean>` is called, you can return `false` if the filter is not allowing the request, meaning that any other filter can still vet-in for the request by returning `true`

## Hard vote

The method can throw an exception to stop the process and return to the client an error.
