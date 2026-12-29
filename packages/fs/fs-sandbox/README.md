---
description: "The sandbox-enforcing ctx.fs backend for deployments and maintainers confining model file mutations to a session workspace."
kind: "package-reference"
---

# @deepseek-ai/dsh-fs-sandbox

English | [中文](README.zh.md)

## Summary

`dsh-fs-sandbox` confines model file writes, edits, patches, deletions, and moves according to each session's sandbox mode. It protects credential files such as the harness's `.credentials.yaml` and `~/.ssh`. On Windows, local-only mode also checks the UNC host before filesystem access in every sandbox mode. Use it instead of `fs-local` with `ctx.sandboxPolicy` when sessions need workspace-confined file changes. Denied operations return `FS_SANDBOX_DENIED`, which filesystem tools present with the active mode and a same-turn escalation hint.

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

The fence covers `writeText`, `writeBytes`, `editText`, `patchText`, `deleteFile`, and `moveFile`. A move checks both source and destination before either effect, so a denied path leaves both files untouched.

Mount this backend instead of `fs-local` when the model's file writes and edits must be confined by the session's sandbox mode and its file tools must not read credential files. The write fence applies per call: the tool layer resolves the calling session's mode and workspace root into the same policy the bash runner receives, so the filesystem and shell families never confine to different roots.

### Minimal composition

Load the shared policy service, then this backend, then the tools; the read-before-edit policy plugin stays optional.

```yaml
- name: '@deepseek-ai/dsh-sandbox-policy'
- name: '@deepseek-ai/dsh-fs-sandbox'
  config:
    cwd: /absolute/path/to/workspace
- name: '@deepseek-ai/dsh-tool-fs'
```

The backend's config is unchanged from the local backend's (`cwd` resolution default and `diffBasisMaxBytes` overwrite bound); the [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-fs-sandbox) is the exhaustive source.

### How the fence behaves

The effective mode comes from the calling session's override or escalation grant, falling back to the deployment default when neither is in force. `read-only` denies every mutation with the structured `FS_SANDBOX_DENIED`. `workspace-write` allows a mutation only when the target canonicalizes under the workspace root, an explicit additional writable root, or a platform temp area (`/tmp`, `os.tmpdir()`) — the same writable set the Seatbelt profile grants. `danger-full-access` removes workspace restrictions and still protects the harness's own credential files by default.

On Windows, local-only mode checks UNC hosts and NT device paths before the first filesystem lookup, including metadata, watches and both paths of a move. This applies to `\\host\share`, `//host/share`, `\\?\UNC\host\share` and `\\.\` / `\\?\` device namespaces even under `danger-full-access`. Under `\\.\` and `\\?\`, only direct drive letters, `Volume{GUID}` roots, `nul`, local named pipes and `UNC` shares for allowed hosts pass; paths containing `..` segments or aliases such as `GLOBALROOT` and `Global` are refused. Loopback hosts, `wsl.localhost`, `wsl$` and hosts matching a port-free `DSH_EGRESS_ALLOW_HOSTS` entry pass the UNC host check. UNC paths supply no port. A blocked path raises `FS_SANDBOX_DENIED` before Windows can look up the share. `DSH_LOCAL_ONLY=0` disables this check. Permitted paths still undergo normal credential and workspace checks.

### Credential files

Reading, listing, or changing a credential file fails with `FS_SANDBOX_DENIED`:

| Files | `read-only` and `workspace-write` | `danger-full-access` |
|---|---|---|
| In `$DSH_HOME` and `~/.dsh`: `.env`, `.credentials.yaml`, its backups, and any `.credentials.yaml` in a directory below | Denied | Denied, unless the harness process has `DSH_ALLOW_CREDENTIAL_FILE_READ=1` in its environment |
| In the OS home: `.ssh`, `.aws`, `.gnupg`, `.git-credentials`, `.netrc`, `_netrc`, `.npmrc`, `.pypirc`, `.docker/config.json`, `.kube/config` | Denied | Allowed |

A symlink, junction, hard link, Windows short name, or different casing that leads to one of these files is refused too. Changes are refused because an edit returns the previous content and a move copies it. Metadata and watches stay available, because they return no content. `DSH_ALLOW_CREDENTIAL_FILE_READ` has no effect in the two confining modes.

### Observable success and failures

For permitted hosts, metadata, watches and reads of ordinary files work as with `fs-local`. Filesystem tools present a sandbox refusal as `[sandbox: file access denied under <mode> mode]` with a retry hint. A one-call escalation can widen the sandbox mode. It cannot grant network access to a blocked UNC host.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the sandbox backend and points at the code that realizes them; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design concept

The backend checks Windows share names before resolving paths because resolution itself can contact a server. It also checks the resolved target before further use. A local link or mapped drive can conceal a network destination from the initial path check. Isolating untrusted code remains the responsibility of `ctx.shell`.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `SandboxedFileSystem`: mode fence on `writeText`/`writeBytes`/`editText`/`patchText`/`deleteFile`/`moveFile`, credential refusal on those and on reads and listings, `sandboxMode` fact |
| [`src/unc.ts`](src/unc.ts) | Windows path and working directory checks using the [shared destination policy](../../util/http-proxy/README.md) |
| [`src/containment.ts`](src/containment.ts) | Ancestor containment check with lexical fast path and identity-based fallback |
| [`src/credentials.ts`](src/credentials.ts) | Whether a path names a credential file; [`dsh-util-bwrap`](../../util/bwrap/README.md) owns the list, which the process sandboxes share |

### How a mutation is fenced

Each mutation resolves the per-call policy (`read-only` throws `FS_SANDBOX_DENIED`), re-canonicalizes the target immediately, and refuses a credential file. `workspace-write` then requires containment under one of the writable roots derived from the single `writableRoots` function — the same set the Seatbelt profile grants, so the fs fence and the bash runner cannot drift. The fresh target is the one mutated, so a symlink ancestor swapped since the tool resolved it is caught.

### How a read is fenced

Each content read and listing re-canonicalizes the target and compares both the requested and the canonical path with the credential locations, by spelling and by filesystem identity. The canonical target that passed is the one read. The locations are derived again for each call, so a new backup or a changed `DSH_HOME` counts at once. A location that cannot be inspected matches by spelling only.

### Threat model

The residual resolve-to-syscall TOCTOU is narrowed by re-canonicalizing immediately before the write and is accepted for this threat model; a kernel-tight boundary would need `openat2`-class primitives whose portability cost is not worth it here. A denial is a structured `FsError`, not stderr inference — an in-process fence knows exactly what it refused.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from this backend to the shared policy home and the confinement decisions behind it.

- [Filesystem subsystem](../../../docs/subsystems/filesystem.md) — exhaustive provider contract, policy events, and error taxonomy.
- [dsh-fs](../fs/README.md) — the `ctx.fs` contract this backend implements.
- [fs-local](../fs-local/README.md) — the local backend this one extends.
- [sandbox-policy](../../sandbox/sandbox-policy/README.md) — the shared per-session policy resolver this backend requires.
- [Process sandbox subsystem](../../../docs/subsystems/sandbox.md) — modes, per-call policy, and fail-closed errors.
- [Cross-family fs sandbox reference](../../sandbox/sandbox-policy/README.md) — the shared mode fence and its escalation choreography.

-----

<a id="model-experience"></a>
## Model Experience

### Filesystem policy and refusals

#### What the model sees

The policy owner contributes capability-neutral `sandbox:policy` context. Indirectly, `dsh-tool-fs` renders this backend's `FS_SANDBOX_DENIED` refusals as the `[sandbox: file access denied under <mode> mode]` marker plus the same-turn escalation hint.

#### Token effect

The current-policy clause adds a small runtime-context message while this backend is mounted; a denial adds the bounded marker and escalation hint to conversation history.

#### KV Cache effect

A standing-policy change appends an owner-rendered superseding runtime-context snapshot after retained history; operation results remain append-only.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the sandbox backend is a poor fit or needs special operational care. They are current package constraints, not a general sandbox comparison or a task backlog.

- **A policy fence, not a kernel boundary** — the check is trusted code over a model-controlled path, so the residual resolve-to-syscall TOCTOU is narrowed (by the in-place re-canonicalization) but not eliminated; adversarial host processes are out of scope. Kernel-grade isolation of untrusted code stays `ctx.shell`'s.
- **Fence-vs-runner parity is derived from one owner** — the writable set comes from `writableRoots`, shared with the Seatbelt profile; a runner profile that defines its writable set elsewhere would drift.
- **Reads use the deployment default mode** — a read carries no per-call policy. A session narrowed below a `danger-full-access` default can still read credential files in the OS home, and an approved escalation does not open them.
- **Search tools bypass the local credential fence** — `grep` and `glob` from [`dsh-tool-fs-search`](../tool-fs-search/README.md) start ripgrep directly, so they can still return the content and names of local credential files; on Windows they do enforce the same local-only UNC share and NT device-path check before spawning ripgrep.
- **Only the listed locations count** — credentials stored elsewhere, copies, and a hard link with another name to a document below the harness home stay readable.
- **Requires `ctx.sandboxPolicy`** — tools use it to resolve each session policy and the backend uses it for agentless-call fallbacks; the backend does not confine without it composed.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
