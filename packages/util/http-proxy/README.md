---
description: "Outbound HTTP proxy support for the harness: how one policy resolved from the launch environment reaches every request Node's fetch would otherwise send direct."
kind: "package-reference"
---

# @deepseek-ai/dsh-http-proxy

English | [中文](README.zh.md)

## Summary

The launcher installs a local-only egress guard and an HTTP proxy policy before plugins load. The guard checks destinations even when an HTTP proxy runs on loopback. A rejected proxy blocks requests for the affected scheme unless they match a bypass.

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

Each profile calls `installProxyFromEnvironment` and `installLocalOnlyFromEnvironment` with its launch snapshot. Using the proxy installer alone gives library callers routing without the profile's socket restriction. Release both installations in reverse order after disposing plugins.

### Writing a new outbound call

Plain `fetch()` and SDKs using `globalThis.fetch` use the installed dispatcher. Check each SDK's transport. The OTLP exporter selects the same route for its Node HTTP agent.

| You are writing | Use |
|---|---|
| A plain request, or an SDK that reaches `globalThis.fetch` | nothing — the global dispatcher already routes it |
| A call that needs its own transport choice, such as HTTP/1.1 only | `createRouteDispatcher(env, { allowH2: false })`, use it as `dispatcher`, close it when done |
| A call that must branch on whether this request is proxied | `proxyRouteFor(url)` |
| An SDK that takes a proxy URL of its own | `proxyRouteFor(url)`, and pass `route.proxy` |
| A spawn whose environment you build yourself | apply `proxyEnvironmentForChild()` to it (`undefined` means remove) |
| A harness that must reach its own fixture server | apply `clearedProxyEnv()` to the spawn |

`proxyRouteFor` answers with the transport that answer assumed, not just the answer: its proxied arm carries the dispatcher already routing by this policy. A caller that read the policy and then built its own transport could have an unmount land between the two and send the request somewhere its branch never cleared.

Constructing `new Agent(...)` and passing it as `dispatcher` overrides the global one and silently bypasses the proxy. `verify-no-bare-dispatcher` rejects that outside this package. A call site that legitimately owns its transport, because it carries per-request state a process-wide dispatcher cannot hold, says so with a `proxy-exempt:` comment on the line.

Verify new transports with a local proxy fixture. Exercise the real SDK so a dependency change that alters routing is visible.

### What the policy reads

`http_proxy`, `https_proxy`, `no_proxy`, and `all_proxy`, lowercase first and uppercase as the fallback, with a blank value treated as unset. `ALL_PROXY` backs both schemes, and HTTPS falls back to the HTTP proxy last — neither Node nor undici derives the first of these on its own. Values come from the launcher's snapshot: an exported variable first, then `$DSH_HOME/.env`. A project's own `.env` cannot carry these names — that file arrives with a clone, and the launcher refuses to start rather than let a repository choose where the harness sends its traffic.

Loopback bypasses the proxy. Set `DSH_EGRESS_ALLOW_HOSTS` in the process environment to allow additional hosts, separated by commas or whitespace. Entries match an exact hostname or IP, optionally with a port (`192.168.1.50:8080`, `[2001:db8::2]:443`). `*.example.com` matches subdomains only. A hostname exception permits its DNS addresses. A nonlocal proxy needs its own exception as well as one for the target. `NO_PROXY` changes routing only.

The guard allows local IPC (Unix sockets and direct Windows `\\.\pipe\` / `\\?\pipe\` names without path traversal) and loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1` and mapped IPv4 loopback). Every DNS answer for a loopback name must be loopback. The same destination policy backs `isLocalPathAllowed` and `isLocalPathWithBaseAllowed` for Windows UNC shares and NT device paths. Only `0`, `false` or `off` in `DSH_LOCAL_ONLY` disables the guard, ignoring case and surrounding whitespace.

### Failures

Invalid, SOCKS and unsupported proxy URLs produce a diagnostic naming the variable. Startup continues. A selected rejected slot, including `ALL_PROXY` when the scheme has no setting, fails with `HttpProxyError` before a connection. Explicit bypasses and loopback stay direct. The independent guard raises `LocalOnlyEgressError` for disallowed destinations. Fetch failures carry the error as their cause.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

### Design philosophy

**One resolution, one matcher.** The dispatcher's per-origin factory and explicit route selection both use `proxyForUrl()`. The guard checks every dispatch, including a reused connection.

**HTTP/2 is the caller's choice.** undici negotiates HTTP/2 by default, and an idle h2 session then raises an informational `UND_ERR_INFO` error that callers treating every uncaught exception as fatal turn into a process exit. `installProxyFromEnvironment` and `createRouteDispatcher` accept `allowH2: false` for a caller that cannot tolerate that event, and neither changes the default for other outbound requests.

**Child environment.** Children retain user-exported proxy values and receive the resolved values for unnamed schemes. The merged bypass list includes loopback. A rejected slot or an unsupported inherited value suppresses `NODE_USE_ENV_PROXY` so Node can start and other tools can still read their own settings.

### Source map

| File | Holds |
|---|---|
| `src/policy.ts` | Resolution and bypass matching; a diagnostic names the variable, never its value. Imports no transport, so it stays loadable where undici is absent. |
| `src/install.ts` | Global dispatcher, policy installation, route selection and child environment. |
| `src/egress-guard.ts` | Destination checks, socket and HTTP hooks, and their disposal. |
| `src/index.ts` | Public installers, route helpers, policy types and errors. |

### Bypass matching

An entry names a host and matches it together with every subdomain under it: `NO_PROXY=example.com` also bypasses `api.example.com`. A leading `.` or `*.` is accepted and means the same thing. An entry may carry a `:port`, and `*` bypasses everything. A bracketed or bare IPv6 literal matches either way — a bare `::1` is *not* read as host `:` port `1`, which is how undici's own matcher fails and why the resolved list carries both `::1` and `[::1]`. CIDR is not matched: an operating system's bypass list often carries `10.0.0.0/8`, which has to be rewritten as suffixes.

-----

<a id="further-exploration"></a>
## Further Exploration

- [Network proxy guide](../../../docs/user/guide/network-proxy.md) — what to export, and why a browser is proxied when a terminal is not.
- [`dsh-web-fetch-http`](../../web/web-fetch-http/README.md) — public-address checks and pinning with and without a proxy.

-----

<a id="model-experience"></a>
## Model Experience

None, as transport policy only: it changes how bytes reach the network and registers no prompt, schema, or result text.

#### KV Cache effect

No direct invalidation: the package contributes no request tokens and never mutates a request prefix, so provider cache reuse is unaffected.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the package is a poor fit. They are current package constraints.

- **HTTP(S) proxies only.** Configure a proxy URL explicitly. The launcher does not discover PAC files or system proxies.
- **No custom certificate authority** — a TLS-intercepting corporate proxy needs `NODE_EXTRA_CA_CERTS` set on the process before launch, which this package neither sets nor validates.
- **Children and workers have separate network controls.** Node children can connect directly when the environment flag is withheld. Workers need their own installation.
- **Scope.** The guard covers new Node TCP connections, standard HTTP agents and guarded undici dispatchers in this JavaScript runtime. It cannot confine UDP, native code, arbitrary local relays or traffic from other processes.
- **Model-authored programs receive no proxy settings** — the Node PTC runtime process does not inherit a proxy URL that may contain `user:password`. Programs must configure their own proxy for direct requests, which remain subject to the execution sandbox.
- **The regression gate sees source, not dependencies** — `verify-no-bare-dispatcher` parses `packages/*/*/src` and `apps/*/src`; tests, scripts, and the internals of a third-party SDK are outside it. That is why every outbound call site also carries an `egress.spec.ts`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Reaching Node's built-in `fetch` from a userland undici relies on both writing the legacy `Symbol.for('undici.globalDispatcher.1')` slot. That is an implicit cross-version coupling, not a contract — see [corepack#834](https://github.com/nodejs/corepack/issues/834) for it breaking. `tests/install.spec.ts` asserts a real request reaches a loopback proxy, so a version bump that breaks the coupling fails there rather than in the field.

</details>
