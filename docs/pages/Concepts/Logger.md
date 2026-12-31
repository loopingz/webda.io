# Loggers


## Log Format

The console logger formats a line with a `sprintf` format: each token has a name and a type.

```
%(m)s: Message
%(l)s: Log level (5 characters)
%(t)d: Timestamp, in milliseconds
%(d)s: Date ISO
%(f)s:%(ll)d:%(c)d %(ff)s: File, line, column and function of the caller
```

The default format is `%(d)s [%(l)s] %(m)s`.

## See also

- [Core Logging](../Modules/core/Logging.md)
- [workout](../Modules/workout/README.md)