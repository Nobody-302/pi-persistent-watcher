# pi-persistent-watcher

> **Early version.** It works in my tests, but so far only on Windows and with Pi 1.12. If something breaks or is confusing, please [report it](https://github.com/Nobody-302/pi-persistent-watcher/issues/new/choose). Ideas are welcome too.

Background work that **survives closing or restarting Pi** and wakes the agent when it finishes, even if Pi was closed in the meantime.

## Install

```bash
pi install git:github.com/Nobody-302/pi-persistent-watcher
```

Tested with Pi 1.12 on Windows.

## When to use it

| Need | Use |
|---|---|
| A job that outlives the current turn while Pi stays open | a background tool such as `bg_run` from [pi-background](https://www.npmjs.com/package/pi-background) |
| A job that has to survive Pi closing or restarting | `watch_start` |

## Tools

**`watch_start`** starts a watcher and returns at once.

| Mode | Give | Wakes the agent when |
|---|---|---|
| `command` | `command` | the shell command ends, with its exit code and the end of its output |
| `pid` | `pid` | that process exits |
| `delay` | `seconds` | the time is up |
| `file` | `path` | the file is created or changed. Changes made while Pi is closed are missed |

**`watch_list`** shows all watchers with their status and exit codes.

**`watch_cancel`** stops one. For `command` it kills the command. For `pid` it only stops watching; pass `kill: true` to end that process too.

## Good to know

- State and full command output are kept in `~/.pi/agent/watchers/` and removed after 7 days. Do not print secrets in a watched command.
- Messages always go to the main chat, also when a sub-agent started the watcher.
- With several Pi windows open, each one keeps its own watchers. When a window is gone, the next one to start takes over. Nothing is delivered twice.
- A restart of the computer ends the commands. They are then reported as `lost`.
- Set `PERSIST_WATCHER_DEBUG=1` to write an event trail to `watchers/debug.log`.

## Thanks

Thanks to [pi-background](https://github.com/pringled/pi-extensions/tree/main/packages/pi-background) by Thomas van Dongen. Its approach to background jobs was the starting point for this extension. If your jobs do not have to survive a restart, use that one.

## Development

`npm install`, then `npm test` and `npm run typecheck`.

## License

MIT
