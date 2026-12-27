---
description: "用 git 工作树快照和文件工具编辑前后的整文件捕获汇总每个顶层轮次改动的文件，以 workspace/changes Session 事件宣告，并在 Session 存活期间提供摘要和逐文件对比；配置、仓库要求与覆盖规则。"
kind: "package-reference"
---

# @deepseek-ai/dsh-workspace-changes

[English](README.md) | 中文

## 概述

本插件为 Web 改动文件卡片汇总每个顶层轮次改动的文件和行数。插件对比 Git 工作树快照，确认本轮只读时跳过结束快照。对于 Git 未覆盖的路径，插件对比文件工具首次编辑前和轮次结束时的整文件副本。没有 Git 或仓库时，只列文件工具的编辑。每条 `workspace/changes` 事件写明轮号。Host 保留摘要和逐文件对比，直到 Session 释放。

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

正式提供的 Web bundle 挂载本插件。任何具备 `subprocess` 能力且 Host 上有 git 可执行文件的组合都可以挂载它：

```yaml
- name: '@deepseek-ai/dsh-workspace-changes'
  config:
    maxFiles: 500
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `timeoutMs` | `3000` | 单条 git 命令允许运行的毫秒数，超时则放弃本轮记录 |
| `outputMaxBytes` | `8388608` | 每条命令保留的 git 输出字节数，diff 列表更大时放弃本轮记录 |
| `maxFiles` | `500` | 单份摘要携带的最大文件数；`total` 仍报告完整数量 |
| `maxFileBytes` | `2097152` | 文件在文件工具编辑前后被捕获、或从快照读出做对比所允许的最大字节数；更大的文件不提供对比，其中在文件工具编辑前后被捕获的也不带行数 |
| `diffTimeoutMs` | `100` | 逐行对比允许运行的毫秒数，超时后退化为整文件替换 |

本插件需要 `subprocess` 与 `fs` 服务。有工作目录且不是子代理来源的 Session 都会被记录；子代理 Session 不记录。快照通过私有 index 写入 Session 自己拥有的临时对象目录，仓库自己的对象库以只读 alternate 的方式挂接；仓库的 index、对象、工作树和 ref 保持不变，用户此前未提交的改动也不会进入摘要。Session 释放时删除该目录。工作目录内的嵌套仓库和 submodule 记录为 gitlink，其内部改动不会出现。不在任何 git 仓库内的工作目录不做快照。没有 git 时——或者 macOS 上只有 `/usr/bin/git` 的开发者工具桩程序时——同样定位不到仓库，插件记录一次日志。两种情况下摘要都只列下文所述的文件工具编辑，并以工作目录作为工作区；shell 的改动不会出现。

在有 Git 可用的仓库中，每轮开始时仍会拍摄基线快照。只有当所有调用都在本地成功执行，并且记录器确认它们使用的是内置的 `read`、`read_image`、`glob`、`grep` 或 `todo_write` 时，才可以跳过第二次快照。`todo_write` 只更新 Session 状态。遇到写入意图、目录切换、子代理或远程执行、调用失败或无法验证的工具时，本轮仍按原流程记录。上一轮的写入不影响本轮判断。

在 `write`、`edit`、`apply_patch` 或有修改作用的 `str_replace_editor` 调用解析目标并取得修改防护之后，记录器在实际修改前把该文件复制到 Session 的临时目录，每轮每个路径只复制第一次，轮次结束时再复制一次；副本按其字节的 SHA-1 命名，相同内容只存一份。这一步不需要 git。仓库定位与显示路径跟随该轮开始时的工作目录；即使 Session 切换目录，文件捕获仍跟随该操作已解析的目标。快照覆盖到的路径保留 git 的行数；其余路径由副本提供，也就是匹配忽略模式的文件、仓库之外的文件，以及没有快照时的每一次文件工具编辑，行数来自两份副本的逐行对比，因此同一文件的重复编辑只计一次，文件工具编辑之后的 shell 改动也包含在内。轮次结束时内容没有变化的路径不会列出。超过 `maxFileBytes` 的副本不会保存：该文件列出时带 `oversized`，没有行数；两侧都这么大的路径同样列出，因为没读过的内容永远不能认定为没有改动。只差一个末尾换行的路径对比为两侧相同，而 git 仍会把那一行计入行数。`/tmp` 与平台临时目录下的文件被排除，除非它们位于仓库内。快照覆盖范围之外只通过 shell 命令做出的改动不会被记录。

记录器跟随 Host 对 Session 目录的每次移动：Session 进入 worktree 之后开始的 turn 在该检出目录中拍快照，并以它为基准列出相对路径；已经开始的 turn 保留它开始时的目录。每个文件携带持久的 `path`——位于工作目录内时为相对路径，否则为绝对路径——以及用于排序和标签的 `display` 路径：相对路径，仓库内位于工作目录之上的文件为 `../` 路径，家目录下的文件为 `~` 路径，其余为绝对路径。文件按 `display` 的码元顺序排序，因此上级路径和绝对路径排在工作目录自身文件之前。`workspace/changes` 事件只携带轮号；`ctx.workspaceChanges.summary(sessionId, seq)` 返回该序号的事件宣告的摘要，Session 已释放或本 Host 进程从未记录时返回 undefined。`ctx.workspaceChanges.diff(sessionId, seq, index, signal)` 对比该下标所列的文件：从两棵快照树或两份副本得出带三行上下文的 hunk；git 报告为二进制或某一侧含 NUL 字节时返回 `binary`；某一侧超过 `maxFileBytes` 时返回 `oversized`。逐行对比运行超过 `diffTimeoutMs` 时退化为一个替换全部行的 hunk，并标记 `coarse`。因此 Host 重启后重新打开的对话，先前轮次既没有卡片也没有对比。

intent 监听器在策略准入后、提供方修改前捕获 `apply_patch` 的每个新增、更新、删除和移动目标；移动捕获两端。Review 将每个路径与首次基线比较并列出净变化，包括中止补丁已经完成的效果。绑定到非本地工具环境的调用不会被捕获，因为它们修改的是该环境中的文件，而不是 Session 目录。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

每个 Session 的 `TurnRecorder` 串行执行 Git 操作。每次 `turn/start` 都将新的基线快照加入队列，各轮的排队任务保留各自的状态。记录器按解析后的工作目录缓存 `rev-parse` 定位到的仓库。它以仓库的索引初始化临时索引，执行 `add --all --ignore-errors`，并接受跳过不可读文件时的退出码 1。`write-tree` 生成树 ID。`GIT_OBJECT_DIRECTORY` 指向 Session 的临时目录，`GIT_ALTERNATE_OBJECT_DIRECTORIES` 指向仓库的对象目录。

记录器在 Loader 加载内置工具提供方时观察工具注册，并核对执行时解析出的工具定义和执行函数。遇到同名替代工具或未观察到的注册时，仍会拍摄结束快照。每个 `tool/call` 都要等到本地执行成功，并收到同一轮、同一步中指向该调用的成功 `tool/result`，才算核对完毕。

本地调用的 `tools/pre-execute` 会等待基线任务完成。`fs/write-intent`、`fs/edit-intent` 和 `fs/delete-intent` 在获得准入后、实际修改前捕获已解析的目标。到了 `agent/turn-stopping`，有工具结果且需要记录的轮次会拍摄第二次快照。记录器运行 `diff-tree -r -M --numstat`，用 `check-ignore` 检查已捕获的路径，并对比快照未覆盖文件的副本。摘要和内容来源按事件序号保存。请求对比时，记录器用 `ls-tree -l` 和 `cat-file blob` 在 `maxFileBytes` 限制内读取快照内容。副本和快照内容采用相同的逐行对比超时限制。

`turn/end` 处理被中断的轮次和上次尝试后收到的结果。此前跳过结束快照后，如果有新的活动，也可能需要重新记录。同一批结果记录失败后不会重复尝试。同一轮后来的空摘要会取代先前的摘要。

git 通过 `subprocess` 能力运行，使用净化后的环境、`GIT_CONFIG_COUNT=0`（凭据清理会移除索引配置的键，因此不继承这些环境配置）、`GIT_TERMINAL_PROMPT=0`、`GIT_OPTIONAL_LOCKS=0`、配置的超时与有界输出。任何步骤失败都会放弃本轮记录并给出警告；下一轮重新开始。Session 释放与插件释放会中止排队的工作、忘记摘要并删除临时目录。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Web 产出物](../../client/ui-deliverables/README.zh.md)——读取所提供摘要并打开其文件的改动文件卡片。
- [子进程能力](../../subprocess/README.zh.md)——git 运行所经过的接缝。
- [历史本轮改动文件卡片决策](../../../.agents/notes/archived/feature/2026-09-11-turn-changed-files-card.md)——快照设计、覆盖规则、暂缓的影子仓库与被否决的备选方案。

<a id="model-experience"></a>
## 模型体验

无，因为记录器只追加一条仅写日志、只有客户端读取的 `workspace/changes` 事件，不注册任何面向模型的内容。

#### KV Cache 影响

这里的内容不会进入模型请求，因此不影响提供方缓存复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 摘要、快照树与捕获的副本只在本 Host 进程内随其 Session 存活；Host 重启后重新打开的对话，先前轮次既没有卡片也没有对比。这是既定行为：Host 已经打不开内容的卡片不显示。
- 启用 `core.splitIndex` 时，Git 仍可能在仓库里写入 `sharedindex.*`。快照命令会覆盖 `core.hooksPath` 并设置 `core.fsmonitor=false`。Git 2.35.1 及更早版本会把这个布尔值当作钩子路径。
- 快照命令会禁用仓库或工作树配置中声明的过滤器，包括这些配置引用的文件中声明的过滤器。只在系统或用户全局配置中声明的过滤器仍会运行。如果两处配置有同名过滤器，快照会禁用它。生成快照期间，配置仍可能变化。
- 插件先在临时索引中记录改动和删除，再用 `git add --renormalize` 重新读取使用被禁用过滤器的文件，避免复用之前经过过滤的内容。禁用 Git LFS 过滤器后，临时存储可能需要容纳完整文件。如果无法确定过滤器或重新读取文件失败，插件会发出警告，只汇总文件工具的改动。
- `rev-parse --absolute-git-dir` 需要 Git 2.13 或更高版本。Git 2.26 之前的版本不支持 `--show-scope`，仓库本地配置中有过滤器或 `extensions.worktreeConfig` 时，插件只汇总文件工具的改动。如果仓库格式不受支持或 Git 出现其他错误，插件会发出警告并放弃本轮记录。
- Session 的首次快照会把工作树里所有未跟踪且未被忽略的文件写进 Session 的临时目录；没有 `.gitignore` 却带着大体积构建产物的仓库，在 Session 释放前会占用同等的临时空间。
- 工作树快照可能把用户或其他进程的编辑归入当前轮次。已确认只读的轮次跳过结束快照时，这些外部编辑不会出现在该轮卡片里。
- 不在任何 git 仓库内的工作目录只列文件工具的编辑，卡片里因此没有 shell 改动；Harness home 下的影子仓库暂缓，直到其排除规则能可靠地代替缺失的 `.gitignore`。
- 快照覆盖范围之外只捕获文件工具点名的路径：那里只被 shell 命令改动的文件不会出现，在首次文件工具调用之前被两者都改过的文件从该调用起开始对比。
- 每次文件工具编辑都会把整个文件复制一次，每轮每个路径一次，上限 `maxFileBytes`，即使快照也覆盖该路径；副本随 Session 的临时目录一起删除。
- 对比会把所列文件的完整文本送到客户端，包括被忽略的文件、工作目录之上的仓库文件和工作区外的文件；摘要路由只送路径、行数和该轮开始时所在的目录。必须把这类内容留在 Host 上的部署应把本插件组合出去。
- 退化为整文件替换的对比携带两侧的全部行，最多两倍 `maxFileBytes`。
- Windows 路径在 `path` 中保留原生分隔符；`display` 始终用斜杠分隔。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
