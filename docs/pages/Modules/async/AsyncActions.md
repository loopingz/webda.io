# Async Actions

This module allows you to execute background tasks (called AsyncAction).
An AsyncAction can run as a child process (LocalRunner), a promise (ServiceRunner) or a kubernetes job (KubeRunner of @webda/kubernetes module).

Using child process or kubernetes job allows you to use other languages to implement your AsyncAction.

When promise is used, you need to implement in Typescript of course.

The AsyncJobService will store the information in a Store, launch the AsyncAction passing it the JobInfo that allows the action to update its status.

The AsyncJobService also allow you to schedule the AsyncAction.

With `includeCron` (the default), `webda async scheduler` launches each `@Cron` operation as an AsyncOperationAction
of its operation id, called as the system with the cron input. The action stores a `system` marker, so the runner
(or `webda async run`) calls the operation as the system again after a queue or a store. Every scheduler schedules the crons: the action of a tick has an
identifier made from the cron and the time of the tick, and the scheduler that creates it is the one that launches it.
So each tick launches one action whatever the number of schedulers, with or without a
[cluster service](../core/Cluster.md), and the action keeps a trace of the run. A scheduled action is taken the same
way, with a conditional write of its status: several schedulers launch it once. A scheduler reads every scheduled action whose time has come, of the actions of services and of operations, and launches ten of them at a time. When a scheduler stops after it took an action or created the action of a tick, and before it sent its message to the queue, the action is launched after `relaunchDelay` (see [the module page](./README.md)). To run something else than an operation at a tick, make an operation that launches it.

## Architecture

Flow with a Queue

import ReferenceDiagram from "@site/src/components/ReferenceDiagram";

<ReferenceDiagram id="async-queued" />

Flow with local run and http hook status

<ReferenceDiagram id="async-local-hook" />

Flow with local run with WebdaAction only

<ReferenceDiagram id="async-local-store" />

## Runner

The runner is the service responsible to launch the action effectively.
It can pick which action it can handle by implementing the method `handleType`

This way you can decide to execute your Python Action with a KubernetesJob configuration and the other with another configuration or a child_process.

### LocalRunner

This runner execute a process locally by using the `child_process`

### ServiceRunner

This runner execute only another service method within the same NodeJS process
It can only be used with AsyncOperationAction

### KubeRunner

This runner launch a Job in a Kubernetes. The job reads its `JOB_SECRET_KEY` from a Secret owned by the Job, so the
service account of the application needs the right to create Secrets.

## Job

### Webda

You can define a Kubernetes Job configuration that run your webda image

```
webda async run
```

It will pick up automatically the job info from the `JOB_*` environment variables (`JOB_ORCHESTRATOR` names the AsyncJobService instance), run the target operation and post its status

### Status hook

A job reports to `JOB_HOOK` (`{apiUrl}<url>/status`) with a `POST` of a JSON report (`status`, `logs`, `results`,
`errorMessage`, `statusDetails`) and three headers:

| Header       | Value                                                                         |
| ------------ | ----------------------------------------------------------------------------- |
| `X-Job-Id`   | `JOB_ID`                                                                      |
| `X-Job-Time` | The time of the request, in milliseconds since the epoch (13 digits)          |
| `X-Job-Hash` | Hex HMAC-SHA256, keyed by `JOB_SECRET_KEY`, of the five lines described below |

The signed text is `webda-job-v2`, the job id, the purpose (`status`), the `X-Job-Time` and the hex SHA-256 of the body
exactly as it is sent, joined by a line feed. The signature is therefore valid for one job, one body and one time:

- the time must be within two minutes of the clock of the orchestrator;
- it must be later than the time of the last request accepted for the job: a request is accepted once, and the reports
  of a job are sent one after the other, each with a later time;
- a wrong signature and an unknown job answer the same `403`.

The answer is the action without its secret. The report with `"status": "RUNNING"` starts the job: its answer carries
what the job runs with (for an operation, the stored context: the session and the input of the user who launched it).
The answers of the following reports do not. Send the hook over `https`: the reports and that first answer are not
encrypted otherwise.

### Python

You can interact with the AsyncJobService API with this primitives.

```python title="job.py"

def check_job():
    if (
        environ.get("JOB_ID") is None
        or environ.get("JOB_SECRET_KEY") is None
        or environ.get("JOB_HOOK") is None
    ):
        raise Exception("JOB_ID, JOB_SECRET_KEY and JOB_HOOK are required")


last_time = 0


def job_headers(body: bytes, purpose="status"):
    # Each request of the job has a later time than the previous one
    global last_time
    last_time = max(round(time.time() * 1000), last_time + 1)
    ts = str(last_time)
    signed = "\n".join(
        ["webda-job-v2", environ.get("JOB_ID"), purpose, ts, hashlib.sha256(body).hexdigest()]
    )
    return {
        "X-Job-Id": environ.get("JOB_ID"),
        "X-Job-Time": ts,
        "X-Job-Hash": hmac.new(
            bytes(environ.get("JOB_SECRET_KEY"), "utf-8"),
            msg=bytes(signed, "utf-8"),
            digestmod=hashlib.sha256,
        ).hexdigest(),
        "Content-Type": "application/json",
    }


def send_status(data=None):
    """
    Send Job Status
    """
    # The signature covers the body: serialize it once and send these bytes
    body = json.dumps(data or {}).encode("utf-8")
    # JOB_HOOK is the full status hook url ({apiUrl}/async/status)
    r = requests.post(environ.get("JOB_HOOK"), data=body, headers=job_headers(body))
    return r.json()
```
