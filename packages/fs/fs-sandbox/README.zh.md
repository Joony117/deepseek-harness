---
description: "强制沙箱的 `ctx.fs` 后端：面向把模型文件变更限制在会话工作区内的部署方与维护者。"
kind: "package-reference"
---

# @deepseek-ai/dsh-fs-sandbox

[English](README.md) | 中文

## 概述

`dsh-fs-sandbox` 按各会话的沙箱模式限制模型对文件的写入、编辑、打补丁、删除与移动。它保护 Harness 的 `.credentials.yaml` 和 `~/.ssh` 等凭据文件。在 Windows 上，启用仅本地模式后，无论采用哪种沙箱模式，后端都会在访问文件系统前检查 UNC 主机。当会话需要将文件变更限制在工作区内时，使用它代替 `fs-local`，并加载 `ctx.sandboxPolicy`。被拒绝的操作返回 `FS_SANDBOX_DENIED`，文件系统工具会显示当前模式和同轮次升级提示。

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

围栏覆盖 `writeText`、`writeBytes`、`editText`、`patchText`、`deleteFile` 和 `moveFile`。移动在任何效果发生前检查源与目标，因此任一路径被拒都会使两端文件保持不变。

当模型的文件写入与编辑必须受会话沙箱模式约束、且其文件工具不得读取凭据文件时，挂载此后端以替代 `fs-local`。写入围栏按调用生效：工具层把调用会话的模式与工作区根目录解析为与 bash runner 收到的相同策略，因此文件系统与 shell 两个能力族绝不会约束到不同根目录。

### 最小组合

先加载共享策略服务，再加载此后端，最后加载工具；编辑前读取策略插件仍为可选。

```yaml
- name: '@deepseek-ai/dsh-sandbox-policy'
- name: '@deepseek-ai/dsh-fs-sandbox'
  config:
    cwd: /absolute/path/to/workspace
- name: '@deepseek-ai/dsh-tool-fs'
```

后端的配置与本地后端完全相同（`cwd` 解析默认值与 `diffBasisMaxBytes` 覆写上限）；[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-fs-sandbox)是完整配置的真源。

### 围栏行为

有效模式来自调用会话的覆盖值或升级授权，两者都未生效时才回退到部署默认值。`read-only` 以结构化 `FS_SANDBOX_DENIED` 拒绝所有变更。`workspace-write` 只允许目标规范化后位于工作区根目录、显式额外可写根目录或平台临时区域（`/tmp`、`os.tmpdir()`）之下的变更——与 Seatbelt profile 授权的可写集合相同。`danger-full-access` 解除工作区限制，默认仍保护 Harness 自身的凭据文件。

在 Windows 上，仅本地模式会在首次查询文件系统前检查 UNC 主机与 NT 设备路径，涵盖元数据查询、监听以及移动操作的源路径和目标路径。即使在 `danger-full-access` 下，`\\host\share`、`//host/share`、`\\?\UNC\host\share` 以及 `\\.\` / `\\?\` 设备命名空间也要接受检查。在 `\\.\` 与 `\\?\` 下，仅放行直接盘符、`Volume{GUID}` 根目录、`nul`、本机命名管道以及目标主机获准的 `UNC` 共享；包含 `..` 路径段或 `GLOBALROOT`、`Global` 等别名的路径均会被拒绝。回环主机、`wsl.localhost`、`wsl$` 以及匹配 `DSH_EGRESS_ALLOW_HOSTS` 中未指定端口条目的主机可通过 UNC 主机检查。UNC 路径不提供端口。被阻止的路径会在 Windows 查询共享目录前抛出 `FS_SANDBOX_DENIED`。设置 `DSH_LOCAL_ONLY=0` 可关闭该检查。获准的路径仍需通过常规凭据和工作区检查。

### 凭据文件

读取、列出或更改凭据文件会以 `FS_SANDBOX_DENIED` 失败：

| 文件 | `read-only` 与 `workspace-write` | `danger-full-access` |
|---|---|---|
| `$DSH_HOME` 与 `~/.dsh` 中的 `.env`、`.credentials.yaml` 及其备份，以及其下级目录中的任何 `.credentials.yaml` | 拒绝 | 拒绝，除非 Harness 进程的环境中有 `DSH_ALLOW_CREDENTIAL_FILE_READ=1` |
| OS 用户主目录中的 `.ssh`、`.aws`、`.gnupg`、`.git-credentials`、`.netrc`、`_netrc`、`.npmrc`、`.pypirc`、`.docker/config.json`、`.kube/config` | 拒绝 | 允许 |

经由符号链接、junction、硬链接、Windows 短文件名或不同大小写指向这些文件时，同样会被拒绝。更改也被拒绝，因为编辑会返回先前的内容，移动会复制内容。元数据与监听不返回内容，因此仍可使用。`DSH_ALLOW_CREDENTIAL_FILE_READ` 在两个受限模式下不起作用。

### 可观察的成功与失败

对于获准的主机，元数据操作、监听和普通文件读取与 `fs-local` 一致。文件系统工具会将沙箱拒绝显示为 `[sandbox: file access denied under <mode> mode]`，并附上重试提示。单次调用的权限升级可以放宽沙箱模式，但不能授予对被阻止的 UNC 主机的网络访问权限。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释沙箱后端背后的设计决策，并指出实现它们的代码位置；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

路径解析本身就可能联系服务器，因此后端先检查 Windows 共享主机名，再解析路径。后端还会在继续使用解析结果前检查目标。本地链接或映射驱动器可能使首次路径检查无法识别网络目标。不可信代码的隔离仍由 `ctx.shell` 负责。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `SandboxedFileSystem`：`writeText`/`writeBytes`/`editText`/`patchText`/`deleteFile`/`moveFile` 上的模式围栏，这些操作以及读取与列出上的凭据拒绝，`sandboxMode` 事实 |
| [`src/unc.ts`](src/unc.ts) | 使用[共享目标策略](../../util/http-proxy/README.zh.md)检查 Windows 路径和工作目录 |
| [`src/containment.ts`](src/containment.ts) | 祖先包含检查，带词法快速路径与基于身份的兜底 |
| [`src/credentials.ts`](src/credentials.ts) | 判断路径是否指向凭据文件；列表归 [`dsh-util-bwrap`](../../util/bwrap/README.zh.md) 所有，与进程沙箱共用 |

### 变更如何被围栏

每次变更先解析按调用策略（`read-only` 抛出 `FS_SANDBOX_DENIED`），立即重新规范化目标，并拒绝凭据文件。`workspace-write` 随后要求目标位于由唯一的 `writableRoots` 函数派生的某个可写根之下——与 Seatbelt profile 授权的集合相同，因此 fs 围栏与 bash runner 不会漂移。被变更的正是这个新目标，因此工具解析后被替换的符号链接祖先也会被发现。

### 读取如何被围栏

每次读取内容或列出目录时，都会重新规范化目标，并把请求的路径与规范路径都同凭据位置比较，既比较拼写，也比较文件系统身份。实际读取的正是通过检查的规范目标。这些位置在每次调用时重新推导，因此新的备份或变更后的 `DSH_HOME` 会立即生效。无法检查的位置只按拼写匹配。

### 威胁模型

解析到系统调用之间残留的 TOCTOU 通过写入前立即重新规范化来缩小，并为该威胁模型所接受；内核严密边界需要 `openat2` 一类原语，其可移植性成本在此不值。拒绝是结构化 `FsError`，而不是 stderr 推断——进程内围栏准确知道自己拒绝了什么。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从本后端逐步进入共享策略归属及其背后的隔离决策。

- [文件系统子系统](../../../docs/subsystems/filesystem.zh.md)——穷尽式提供方约定、策略事件与错误分类体系。
- [dsh-fs](../fs/README.zh.md)——本后端实现的 `ctx.fs` 约定。
- [fs-local](../fs-local/README.zh.md)——本后端扩展的本地后端。
- [sandbox-policy](../../sandbox/sandbox-policy/README.zh.md)——本后端所需的共享逐会话策略解析器。
- [进程沙箱子系统](../../../docs/subsystems/sandbox.zh.md)——模式、逐调用策略与故障关闭错误。
- [跨能力族 fs 沙箱参考](../../sandbox/sandbox-policy/README.zh.md)——共享模式围栏及其升级编排。

-----

<a id="model-experience"></a>
## 模型体验

### 文件系统策略与拒绝

#### 模型看到的内容

策略归属方贡献与具体能力无关的 `sandbox:policy` 上下文。作为间接影响，`dsh-tool-fs` 会把本后端的 `FS_SANDBOX_DENIED` 拒绝渲染为 `[sandbox: file access denied under <mode> mode]` 标记和同轮次升级提示。

#### Token 影响

该后端挂载期间，当前策略条款会增加一条简短的运行时上下文消息；拒绝则会把有界标记与升级提示追加到对话历史。

#### KV Cache 影响

常驻策略发生变化时，会在保留的历史之后追加一份由归属方渲染、取代先前状态的运行时上下文快照；操作结果保持仅追加。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明沙箱后端何时不合适，或何时需要特别的运维注意。它们是当前包约束，不是通用沙箱对比或任务积压。

- **策略围栏，而非内核边界**：该检查是可信代码处理模型控制的路径，因此解析到系统调用之间残留的 TOCTOU 会被原位重新规范化缩小，但不会消除；对抗性宿主进程不在范围内。不可信代码的内核级隔离仍属于 `ctx.shell`。
- **围栏与 runner 的一致性由单一所有方派生**：可写集合来自 `writableRoots`，该函数与 Seatbelt profile 共享；在其他位置定义可写集合的 runner profile 会发生漂移。
- **读取使用部署默认模式**：读取不携带按调用策略。默认值为 `danger-full-access` 时，被收窄的会话仍可读取 OS 用户主目录中的凭据文件；获批的升级也不会开放这些文件。
- **搜索工具绕过本机凭据围栏**：[`dsh-tool-fs-search`](../tool-fs-search/README.zh.md) 的 `grep` 与 `glob` 直接启动 ripgrep，因此仍可返回本机凭据文件的内容与名称；在 Windows 上，两者会在启动 ripgrep 前执行相同的仅本地 UNC 共享与 NT 设备路径检查。
- **只识别列出的位置**：存放在别处的凭据、副本，以及以其他名称指向 Harness 主目录下级文档的硬链接，仍然可读。
- **要求 `ctx.sandboxPolicy`**：工具使用它解析每个会话策略，后端用它处理无 agent（智能体）调用的回退；未组合该服务时，后端不会实施约束。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
