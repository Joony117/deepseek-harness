---
description: "Bubblewrap (bwrap) arguments and stderr diagnostics that confine a Linux command's file writes under a read-only or workspace-write sandbox policy; used by dsh-sandbox-local and the dsh-exec-host daemon."
kind: "package-library"
---

# @deepseek-ai/dsh-util-bwrap

English | [中文](README.zh.md)

## Summary

Use `dsh-util-bwrap` to run a Linux command under Bubblewrap (`bwrap`) so that it writes only where a sandbox policy allows and cannot read the host's credential files. `bwrapRunnerArgv` returns the `bwrap` program and profile arguments that precede `--` and the command; `bwrapProfileArgs` returns the profile arguments alone. `BWRAP_DENIAL_SIGNATURES` and `BWRAP_RUNNER_FAILURE_RULES` let a caller tell a write the profile denied from a Bubblewrap failure that stopped the command from running. [`dsh-sandbox-local`](../../sandbox/sandbox-local/README.md) imports this library for its Linux `bwrap` runner, and the daemon of [`dsh-exec-host`](../../experimental/exec-host/README.md) imports it for the commands of a confined run; the library registers no service.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Import the builders when you construct a Bubblewrap invocation yourself. Mount [`dsh-sandbox-local`](../../sandbox/sandbox-local/README.md) instead when a command needs a runner chosen for the current platform, a functional probe, and fail-closed behavior.

### When to use it

`dsh-sandbox-local` uses this library at three call sites: the `bwrap` rung of its Linux runner chain, the probe that decides whether that rung is usable, and the profile arguments it appends to an operator-configured `runnerCommand`. The `dsh-exec-host` daemon uses it at two: the wrap of each command of a confined run, which carries both diagnostic constants, and the probe behind the runners its handshake reports. The Bubblewrap end-to-end suites run the same read-only profile to decide whether the host can run `bwrap`.

### Entry point

```ts
import { spawnSync } from 'node:child_process'
import { matchesSignature } from '@deepseek-ai/dsh-sandbox'
import { BWRAP_DENIAL_SIGNATURES, bwrapProfileArgs } from '@deepseek-ai/dsh-util-bwrap'

const policy = { mode: 'read-only', workspaceRoot: '/home/me/project' } as const
const command = ['bash', '-c', 'echo hi > /home/me/project/denied.txt']
const result = spawnSync('bwrap', [...bwrapProfileArgs(policy), '--', ...command], { encoding: 'utf8' })
const denied = matchesSignature(result.status, result.stderr, BWRAP_DENIAL_SIGNATURES)
```

The command can read the host tree except its credential files, but the write fails with `Read-only file system`, so `denied` is `true`. Under `workspace-write`, the same command can write inside the workspace root, inside each explicit extra directory, and in a private `/tmp`. `bwrapRunnerArgv(policy)` returns the same invocation as one array, `['bwrap', ...bwrapProfileArgs(policy)]`.

### Failures

Under `workspace-write`, an extra directory that is missing, is not a directory, or is reached through a symlink makes the builder throw `SandboxInvalidRootError` (`SANDBOX_INVALID_ROOT`) before any process starts. `read-only` ignores extra directories. When Bubblewrap cannot set up the sandbox, for example because the host does not allow unprivileged user namespaces, it prints a line that starts with `bwrap: ` on stderr and the command does not run; `BWRAP_RUNNER_FAILURE_RULES` matches that line on any nonzero exit.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The profile restricts file writes, credential reads, and process visibility; the rest of the host file tree stays readable.

### Profile arguments

`--ro-bind / /` makes the host tree readable and read-only. `--dev /dev` mounts a fresh `/dev`. `--unshare-pid` with `--proc /proc` gives the command a private PID namespace: the command manages its own descendants but cannot see host processes, so procfs links such as `/proc/1/root` cannot bypass the read-only mounts. `--die-with-parent` kills the sandboxed processes when the process that started `bwrap` dies. The [historical private-PID note](../../../.agents/notes/archived/bug-fix/2026-08-06-bwrap-private-pid-namespace.md) records why the PID namespace is private.

One more mount hides each credential path that exists: `--ro-bind /dev/null` covers a file, and an empty `--tmpfs` made read-only with `--remount-ro` covers a directory. These mounts come before the `workspace-write` mounts, so a credential path inside a writable root stays readable.

Under `workspace-write`, `--tmpfs /tmp` replaces `/tmp` with an empty file system that disappears when the command exits, and one `--bind` per root makes the workspace root and each explicit extra directory writable. `workspaceWritableRoots` from [`dsh-sandbox`](../../sandbox/sandbox/README.md) supplies those roots canonical and deduplicated, and raises `SandboxInvalidRootError` for an unusable extra directory.

### Credential paths

`credentialPaths` lists `.env`, `.credentials.yaml`, and that document's backups in `$DSH_HOME` and `~/.dsh`, then `.ssh`, `.aws`, `.gnupg`, `.git-credentials`, `.netrc`, `_netrc`, `.npmrc`, `.pypirc`, `.docker/config.json`, and `.kube/config` in the OS home. Each path is canonical, so a linked `~/.ssh` names the directory that holds the keys. The list follows the current environment and file system; callers derive it for each operation. The Seatbelt profile of `dsh-sandbox-local` and the tool fence of [`dsh-fs-sandbox`](../../fs/fs-sandbox/README.md) deny the same list. An account without a home contributes no paths.

### Diagnostics

`BWRAP_DENIAL_SIGNATURES` holds the `EROFS` text that a write to a read-only bind produces. `BWRAP_RUNNER_FAILURE_RULES` matches Bubblewrap's `bwrap: ` diagnostic prefix without an exit-code gate, because Bubblewrap does not reserve an exit status for its own failures. The `RunnerFailureRule` JSDoc in [`dsh-sandbox`](../../sandbox/sandbox/src/index.ts) defines how a consumer applies a rule.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `bwrapProfileArgs`, `bwrapRunnerArgv`, `BWRAP_DENIAL_SIGNATURES`, and `BWRAP_RUNNER_FAILURE_RULES` |
| [`src/credential-paths.ts`](src/credential-paths.ts) | `credentialPaths` and `CREDENTIALS_DOCUMENT_NAME` |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read the provider first, then the sandbox contract it implements.

- [Local sandbox provider](../../sandbox/sandbox-local/README.md) — selects and probes the `bwrap` runner and carries these diagnostics on each wrapped command.
- [Execution hosts](../../experimental/exec-host/README.md) — the daemon that wraps each command of a confined run with `bwrapRunnerArgv` on another machine.
- [Sandbox seam package](../../sandbox/sandbox/README.md) — `SandboxPolicy`, `RunnerFailureRule`, and the writable-root derivation.
- [Process sandbox subsystem](../../../docs/subsystems/sandbox.md) — modes, per-call policy, and denial and runner-failure classification.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through [`dsh-sandbox-local`](../../sandbox/sandbox-local/README.md), which carries these denial and runner-failure signatures on each wrapped command, and [`dsh-bash-sandbox`](../../shell/bash-sandbox/README.md), which renders the resulting facts; the profile arguments stay outside context.

#### KV Cache effect

No direct invalidation; the named consumers own any request-prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits describe what the profile and its diagnostics do not cover. They are current package constraints, not a task backlog.

- **No availability check** — The builders assume that `bwrap` is on `PATH` and that the host allows the namespaces Bubblewrap needs. `dsh-sandbox-local` probes the host before it selects the `bwrap` runner.
- **Other reads and network are unconfined** — The profile confines file writes and hides credential files and host processes; it leaves other file reads, network access, and other host resources unconfined.
- **Credential mounts are fixed at start** — A credential file that appears after the command starts is not hidden. Replacing a hidden file on the host removes its mount, so a command that is still running can read the new file.
- **Signature-only runner-failure rule** — The rule has no exit-code gate, so a wrapped command that exits nonzero and prints a stderr line containing `bwrap: `, such as a failed nested `bwrap`, is classified as a Bubblewrap failure.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
