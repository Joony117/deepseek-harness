---
description: "Harness 的出站 HTTP 代理支持：从启动环境解析出的一份策略，如何覆盖到 Node fetch 本来会直连的每一个请求。"
kind: "package-reference"
---

# @deepseek-ai/dsh-http-proxy

[English](README.md) | 中文

## 概述

启动器在加载插件前安装仅限本机的出站限制和 HTTP 代理策略。即使 HTTP 代理运行在回环地址上，也会检查目标。代理配置被拒绝时，对应协议的请求会被阻止，命中绕过规则的请求除外。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

每个 profile 都用启动快照调用 `installProxyFromEnvironment` 和 `installLocalOnlyFromEnvironment`。单独使用代理安装函数时，库调用方只获得路由策略。插件释放后，按安装顺序的逆序撤销两项设置。

### 编写新的出站调用

普通 `fetch()` 和使用 `globalThis.fetch` 的 SDK 使用已安装的 dispatcher。请检查各 SDK 的实际传输。OTLP 导出器为其 Node HTTP agent 选择相同的路由。

| 你要写的东西 | 使用 |
|---|---|
| 普通请求，或最终落到 `globalThis.fetch` 的 SDK | 什么都不用——全局 dispatcher 已经在路由它 |
| 需要自带传输选择的调用，例如只走 HTTP/1.1 | `createRouteDispatcher(env, { allowH2: false })`，作为 `dispatcher` 传入，用完关闭 |
| 需要按“这次请求是否走代理”分支的调用 | `proxyRouteFor(url)` |
| 接受自有代理 URL 的 SDK | `proxyRouteFor(url)`，把 `route.proxy` 传进去 |
| 由你自己构造环境的 spawn | 把 `proxyEnvironmentForChild()` 应用到该 spawn（`undefined` 表示删除） |
| 必须连到自带 fixture（测试前置数据）服务器的 harness | 把 `clearedProxyEnv()` 应用到该 spawn |

`proxyRouteFor` 给出的不只是答案，还有该答案所假定的传输：走代理的那一支携带着此刻正按该策略路由的 dispatcher。若调用方先读策略、再自建传输，卸载就可能落在两次读取之间，把请求发往其分支从未放行的去处。

构造 `new Agent(...)` 再作为 `dispatcher` 传入会覆盖全局 dispatcher，从而静默绕开代理。`verify-no-bare-dispatcher` 会在本包之外拒绝该写法。确实自有传输的调用点（因为它携带进程级 dispatcher 无法承载的单次请求状态）要在该行用 `proxy-exempt:` 注释说明。

用本地代理测试新传输。通过实际 SDK 发出请求，以便发现依赖变更导致的路由变化。

### 策略读取哪些值

`http_proxy`、`https_proxy`、`no_proxy` 与 `all_proxy`，小写优先、大写兜底，空值视为未设置。`ALL_PROXY` 为两种协议兜底，HTTPS 最后回退到 HTTP 代理——其中第一条 Node 与 undici 都不会自行推导。取值来自启动器的快照：先看导出的环境变量，再看 `$DSH_HOME/.env`。项目自己的 `.env` 不能携带这些名字——那个文件随 clone 一起到来，启动器宁可拒绝启动，也不让一个仓库决定 Harness 把流量发往何处。

回环目标绕过代理。在进程环境中设置 `DSH_EGRESS_ALLOW_HOSTS` 可放行其他主机，用逗号或空白分隔。每项精确匹配主机名或 IP，可带端口（`192.168.1.50:8080`、`[2001:db8::2]:443`）。`*.example.com` 仅匹配子域。放行主机名也放行其 DNS 解析地址。使用非本机代理时，需要同时放行代理和目标。`NO_PROXY` 只改变路由。

出站限制允许本机 IPC（Unix 套接字以及不含路径穿越的直接 Windows `\\.\pipe\` / `\\?\pipe\` 名称）和回环目标（`localhost`、`*.localhost`、`127.0.0.0/8`、`::1` 及映射的 IPv4 回环地址）。回环名称的所有 DNS 结果都必须是回环地址。同一套目标策略也通过 `isLocalPathAllowed` 和 `isLocalPathWithBaseAllowed` 约束 Windows UNC 共享与 NT 设备路径。只有将 `DSH_LOCAL_ONLY` 设为 `0`、`false` 或 `off` 才会关闭该限制，忽略大小写及首尾空白。

### 失败处理

代理 URL 无效、使用 SOCKS 或协议不受支持时，诊断会指出变量名，启动继续。若选中的配置被拒绝（包括未单独配置该协议时采用的 `ALL_PROXY`），连接前会抛出 `HttpProxyError`。显式绕过的目标和回环地址仍然直连。独立的出站限制会对未放行的目标抛出 `LocalOnlyEgressError`。fetch 失败时通过 cause 保留该错误。

-----

<a id="understand-the-implementation"></a>
## 理解实现

### 设计理念

**一次解析，一个匹配器。** dispatcher 的每个 origin 工厂与显式路由选择都使用 `proxyForUrl()`。出站限制检查每一次请求分派，包括复用连接的请求。

**HTTP/2 由调用方选择。** undici 默认协商 HTTP/2，空闲的 h2 会话随后会抛出信息性的 `UND_ERR_INFO` 错误；把所有未捕获异常都当致命的调用方会因此退出进程。`installProxyFromEnvironment` 与 `createRouteDispatcher` 接受 `allowH2: false`，供不能容忍该事件的调用方使用，两者都不改变其他出站请求的默认值。

**子进程环境。** 子进程保留用户导出的代理值，未指定的协议使用解析后的值。合并后的绕过列表包含回环地址。若配置被拒绝或继承的值不受支持，则不设置 `NODE_USE_ENV_PROXY`，使 Node 可以正常启动，其他工具仍可读取自己的设置。

### 源码地图

| 文件 | 承载 |
|---|---|
| `src/policy.ts` | 解析与绕过匹配；诊断只点名变量，从不带出它的值。不引入任何传输实现，因此在没有 undici 的环境中仍可加载。 |
| `src/install.ts` | 全局 dispatcher、策略安装、路由选择与子进程环境。 |
| `src/egress-guard.ts` | 目标检查、套接字与 HTTP 钩子及其释放。 |
| `src/index.ts` | 对外提供的安装函数、路由辅助函数、策略类型和错误。 |

### 绕过匹配

一个条目写的是主机名，它连同其下所有子域名一起匹配：`NO_PROXY=example.com` 也会放行 `api.example.com`。前缀 `.` 或 `*.` 可以写，含义相同。条目可带 `:port`，`*` 则放行全部。带方括号与裸写的 IPv6 字面量都能匹配——裸写的 `::1` **不会**被读成主机 `:` 端口 `1`，而 undici 自带的匹配器正是这样出错的，这也是解析结果中同时携带 `::1` 与 `[::1]` 的原因。CIDR 不参与匹配：操作系统的绕过列表常含 `10.0.0.0/8`，必须改写成后缀形式。

-----

<a id="further-exploration"></a>
## 进一步探索

- [网络代理指南](../../../docs/user/guide/network-proxy.zh.md)——需要导出什么，以及为什么浏览器走代理而终端不走。
- [`dsh-web-fetch-http`](../../web/web-fetch-http/README.zh.md)——直连及使用代理时的公网地址检查与固定。

-----

<a id="model-experience"></a>
## 模型体验

无。本包只承担传输策略：它改变字节如何抵达网络，不注册任何提示词、schema 或结果文本。

#### KV Cache 影响

不会直接失效：本包不贡献任何请求 token，也从不改变请求前缀，因此提供方缓存复用不受影响。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制界定了本包不适用的场景，属于当前的包级约束。

- **仅支持 HTTP(S) 代理。** 请显式配置代理 URL。启动器不会自动发现 PAC 文件或系统代理。
- **不支持自定义证书颁发机构**——做 TLS 拦截的企业代理需要在启动前为进程设置 `NODE_EXTRA_CA_CERTS`，本包既不设置也不校验它。
- **子进程和工作线程的网络控制各自独立。** 未设置环境标志时，Node 子进程可以直连。工作线程须自行安装策略。
- **范围。** 限制适用于当前 JavaScript 运行时中新建的 Node TCP 连接、标准 HTTP agent 和受保护的 undici dispatcher。它无法约束 UDP、原生代码、任意本地中继或其他进程的流量。
- **模型编写的程序不接收代理配置**——Node PTC 运行时进程不继承可能含有 `user:password` 的代理 URL。程序直接发起请求时必须自行配置所需的代理，请求仍受执行沙箱约束。
- **防回归门禁只看源码，看不到依赖内部**——`verify-no-bare-dispatcher` 解析 `packages/*/*/src` 与 `apps/*/src`；测试、脚本以及第三方 SDK 的内部都在其之外。这正是每个出网点还各配一份 `egress.spec.ts` 的原因。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>面向维护者的工作上下文——点击展开</summary>

userland undici 能触及 Node 内置的 `fetch`，依赖的是两者都会写入 legacy 的 `Symbol.for('undici.globalDispatcher.1')` 槽位。那是跨版本的隐式耦合，不是约定——参见 [corepack#834](https://github.com/nodejs/corepack/issues/834) 中它失效的实例。`tests/install.spec.ts` 断言真实请求会抵达一个 loopback 代理，因此破坏该耦合的版本升级会在那里失败，而不是流到线上。

</details>
