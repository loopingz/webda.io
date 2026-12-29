# Request profiler

`RequestProfiler` records a CPU profile of the requests that ask for one, to see where a slow request spends its time
on a running application.

```json
{
  "services": {
    "Profiler": {
      "type": "Webda/RequestProfiler",
      "token": "a-long-random-value",
      "folder": "./profiles"
    }
  }
}
```

A request that carries the token in the `x-webda-profile` header is profiled from its start to its result:

```bash
curl -i -H "x-webda-profile: a-long-random-value" https://api.example.com/tasks
# x-webda-profile-id: 0a8e4b53-3f5c-4a57-9d0a-2f1c6f0d7c11
```

The profile is written as `<id>.cpuprofile` in the folder: open it in the Performance panel of Chrome DevTools, or in
VS Code.

| Parameter     | Default           | Role                                                                             |
| ------------- | ----------------- | -------------------------------------------------------------------------------- |
| `token`       | none              | What the header must hold. Without it, nothing is profiled                       |
| `header`      | `x-webda-profile` | The request header that asks for a profile; the answer has `<header>-id`         |
| `folder`      | `./profiles`      | Where the profiles are written                                                   |
| `maxDuration` | `30000`           | How long a profile lasts at most, in milliseconds, for a request that never ends |

What to know before using it:

- the profiler of V8 records the whole process, so the profile also holds what the other requests ran meanwhile;
- one request is profiled at a time: another one that asks meanwhile is answered `x-webda-profile: busy` and is not
  profiled;
- a profile slows the process down and shows the code every request runs: keep the token secret, and give it as an
  encrypted value of the configuration;
- the profile is written once the result is known, on the instance that served the request.
