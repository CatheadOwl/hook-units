---
description: "Specification of the host profile v1 — the data file that tells the validator, the landing engine and the runtime shim everything about one host: events, matcher semantics, tool vocabulary, carriers, entry rendering, timeouts, failure policy and the runtime input/output mapping; the core code branches only on the categories named here"
---

# 宿主档案 · 规范（v1）

一个宿主一份 JSON，放在 `profiles/<id>.json`，符合 `schema/host-profile.schema.json`。核心代码只按本文定义的类别取分支，不按宿主的名字。新增一个宿主，正常情况下只需要新增一份数据。

## 1. 标识与事件

- `host` 是稳定标识，出现在 `--host` 参数与注册条目里。
- `events` 以通用事件名为键。每项的 `native` 是宿主自己的事件名，`target` 是宿主的 matcher 所比对的对象：`tool`、`prompt`、`source`、`response`、`none`。
- 通用事件名就是 Claude Code 的事件名。宿主没有的事件不出现在表里，校验器据此给出 `event-unsupported`。

## 2. matcher

| 字段 | 取值 | 含义 |
|---|---|---|
| `kind` | `claude`、`regex`、`anchored-regex` | 宿主怎么解释匹配串。`claude` 是精确名或列表，否则不锚定的正则 |
| `toolNames` | `general`、`native` | 匹配时看到的是通用工具名，还是宿主自己的工具名 |
| `invalidRegex` | `never-matches`、`skip-and-report`、`literal-fallback` | 非法正则的处置：永不匹配、跳过该条并报告、退回字面全等匹配。只用于文档与提示，校验器一律把非法正则当错误 |

`tools` 是通用工具名到宿主匹配记号的表。`toolNames` 为 `native` 时必须覆盖单元用到的每个工具名；为 `general` 时可选，用来补别名，例如 ZCode 的 `Edit` 记作 `Edit|ApplyPatch`。

## 3. 能力声明

可选的 `capabilities` 是跨宿主可检查的保证，不记录推测性的功能清单。v1 支持两组能力。只要宿主承载 `general` 协议，`cwd` 能力就必须声明为已知来源并标记 `required: true`。整份能力段仍可省略给只承载 `native` 协议的宿主。

| 字段 | 形状 | 含义 |
|---|---|---|
| `blocking` | `{ guarantee, events }` | `guarantee` 取 `guaranteed`、`best-effort`、`unknown`。`events` 是宿主能可靠阻断的通用事件数组 |
| `cwd` | `{ source, required }` | `source` 取 `envelope`、`native`、`unknown`。`required` 表示宿主是否应为每次调用提供 cwd |

安全单元通过清单的 `requires` 声明硬要求。校验器在能力缺失时给出 `capability-unavailable` 错误，入口运行时对已声明的 `cwd: "known"` 也拒绝使用未知目录。后续能力要先扩展 profile schema 并增加契约测试，不能把未知能力解释成已保证。

翻译规则：

1. 列表写法的 matcher 逐个记号查 `tools`。查不到就是 `tool-unsupported`。
2. 正则写法的 matcher 要求 `toolNames` 为 `general`，否则 `matcher-untranslatable`。
3. `kind` 不是 `claude` 而 matcher 是正则时，附一条 `matcher-semantics` 的警告。
4. `*` 在每个宿主上都等同于不写 matcher。
5. 宿主在某个事件上不做匹配（`target` 为 `none`）而单元带了 matcher 时，结论是 `matcher-not-applicable`，该单元在这个宿主上不落盘。

## 4. 配置面

**载体。** `config.carriers` 按作用域给出 `{ path, hooksPointer, envelope, admission? }`。`path` 里可以用 `{home}` 与 `{project}`。`hooksPointer` 是 JSON 指针，指向载体里放钩子的那个值。`envelope` 为 `cowritten` 时载体还装着别的设置，只碰钩子子树；为 `dedicated` 时整个文件就是钩子文件。`admission` 为 `trust` 表示宿主只运行用户在它自己的界面里信任过的钩子，声明一变就要重新信任；缺省 `none`。落盘引擎在往这类载体写入或更新条目之后，给出一条 `trust-required` 提示。

**布局。** `config.layout`：

| 字段 | 取值 | 含义 |
|---|---|---|
| `family` | `grouped`、`flat` | `grouped` 是每个事件一个数组，元素为 `{ matcher?, hooks: [条目] }`；`flat` 是每个事件一个条目数组，matcher 写在条目上 |
| `eventsKey` | 字符串或 `null` | 事件表挂在钩子值的哪个键下。`null` 表示直接挂在钩子值下 |
| `requiredFlags` | 对象或 `null` | 钩子值上必须存在的开关，例如 ZCode 的 `enabled: true`。落盘时补齐 |
| `fileEnvelope` | 对象或 `null` | 专职文件的顶层形状：`required` 是必须存在的键值，`allowed` 是允许的其它键 |

**条目渲染。** `config.entry`：

| 字段 | 含义 |
|---|---|
| `type` | `{ field, value }` 或 `null`。条目的类型戳 |
| `exec.form` | `argv` 或 `shell`。`argv` 时可执行文件进 `commandKey`、参数数组进 `argsKey`；`shell` 时整条命令串进 `commandKey` |
| `exec.quoting` | 按平台选引号规则，只在 `shell` 时用。`win32` 取 `cmd`、`powershell` 或 `cmd+powershell`，`posix` 取 `sh`。`cmd` 是 cmd.exe 的双引号；`powershell` 是单引号加调用操作符 `&`，只在 PowerShell 下解析得开；`cmd+powershell` 渲染成 cmd.exe 与 PowerShell 都解析得开的写法，用在命令串交给哪个 shell 不由本仓决定的宿主（见下文） |
| `timeout` | `{ field, unit }`，`unit` 取 `ms` 或 `s` |
| `timeoutLimits` | `defaultMs`，可选的 `minMs`、`maxMs`，以及按事件的 `byEvent` |
| `enable` | `{ field }` 或 `null`。宿主有逐条启停字段时给出 |
| `failure` | `{ field, block, blockableEvents }` 或 `null`。宿主能表达“失败即阻断”时给出 |
| `label` | `{ field }` 或 `null`。宿主有给人看的名字字段时，写入单元的 `id` |
| `allowedKeys`、`allowedKeysByType` | 宿主在条目上接受的键。渲染结果必须是其子集，否则是本项目的内部错误 |

注册到宿主的命令恒为 `node <本项目的入口> exec --host <宿主> --unit <id>`。`argv` 形式的解释器写运行本仓的 node 的绝对路径；`shell` 形式按引号规则渲染，`cmd+powershell` 规则下解释器可能是裸的 `node.exe`（见下一段）。超时写的是 `timeoutMs` 加上入口的开销余量，缺省 2000 毫秒，换算到宿主的单位时向上取整。

**Windows 上两种 shell 都解析得开的命令串**（`cmd+powershell`）。带引号的命令名在 PowerShell 里是一个字符串而不是调用，要靠 `&`；`&` 在 cmd.exe 里又是命令分隔符。所以命令名不加引号：解释器的绝对路径不需要引号时照写，需要时写裸的文件名（`node.exe`），由宿主拉起钩子时的 `PATH` 解析。其余的词只由字母、数字和 `\ / : . + _ -` 组成时照写，否则加双引号；`"`、`%`、`$`、反引号、`!` 在双引号里两种 shell 的读法不同，出现在任何一个词里，这个单元在该宿主上不落盘，结论是 `policy-unexpressible`。比较与折算一律按同一条规则重新渲染，所以载体的内容始终是这条规则下的写法（[注册表与合并法](registry-and-merge.md)第 3 节）。

**事实。** `config.facts` 只用于展示与提示，代码不据此分支：`identity`、`trust`、`failureDefault`。

## 5. 运行时映射

`runtime` 段存在，表示入口为这个宿主翻译输入与输出。不存在时，`protocol: "general"` 的单元得到 `runtime-unmapped`。

**输入。**

| 字段 | 含义 |
|---|---|
| `fieldNames` | `claude`，或一张“通用字段名 → 宿主字段名”的表。`claude` 表示键名相同 |
| `eventNames` | `general` 或 `native`。后者经 `events` 表反向映射 |
| `toolNames` | `general` 或 `native`。后者经 `nativeToolMap` 映射到通用工具名 |
| `nativeToolMap` | 宿主工具名到通用工具名的表 |
| `patchTools`、`patchInputKeys` | 参数里带补丁文本的工具名，以及补丁文本可能在的键 |
| `profileTools` | 通用工具名按 `shell`、`read`、`edit`、`write`、`fetch`、`search` 分组，用来生成 `tool_profile` |

归一步骤：读宿主原生的标准输入；按 `fieldNames` 改键名；把事件名与工具名换成通用的；补丁类工具解析补丁头，生成 `file.modify` 的 operations，工具名取 `Edit` 或 `Write`；按 `profileTools` 生成 `tool_profile`；把原生的值放进 `host` 段。

**输出。**

| 字段 | 取值 | 含义 |
|---|---|---|
| `strict` | 布尔 | 为真时，宿主不认识的键一律不写出，并在标准错误上留一行说明 |
| `hookEventName` | `required`、`optional`、`forbidden` | `hookSpecificOutput` 里的事件名怎么处理。写出时用宿主自己的事件名。提供方没有给 `hookSpecificOutput` 时不凭空合成 |
| `additionalContext` | `hookSpecificOutput`、`topLevel` | 上下文字段放哪 |
| `permissionDecision` | `hookSpecificOutput`、`topLevel`、`topLevel:decision`、`unsupported` | 工具前裁决放哪。`topLevel` 是顶层的 `permissionDecision` 加 `permissionDecisionReason`；`topLevel:decision` 是顶层的 `decision` 加 `reason` |
| `permissionDecisionValues` | 三个取值各自的去向，或 `null` | `allow`、`deny`、`ask` 的对应。`ask` 为 `null` 时按 `unsupportedAsk` 处理 |
| `unsupportedAsk` | `deny`、`drop` | `ask` 表达不了时降级成拒绝，还是丢弃并告警 |
| `updatedInput` | `hookSpecificOutput`、`topLevel:modifiedArgs`、`hookSpecificOutput.tool_input`、`unsupported` | 改参放哪 |
| `permissionRequest` | `hookSpecificOutput.decision`、`topLevel`、`unsupported` | 权限请求的裁决放哪 |
| `universal` | 四个通用字段各自是否支持 | `continue`、`stopReason`、`systemMessage`、`suppressOutput` |
| `block` | `json`、`exit2` | 顶层 `decision: "block"` 在这个宿主上怎么表达 |
| `exit2.blocks` | 事件数组 | 退出码 2 在哪些事件上是阻断。其余事件上，退出码 2 本身只是告警；单元要求失败即阻断而事件不在数组里时，`block` 为 `json` 的宿主改用 JSON 阻断，`block` 为 `exit2` 的宿主放行并在标准错误上告警 |
| `exit2.unreliablePlatforms` | 平台名数组，可省略 | 钩子进程的退出码 2 在这些平台上到不了宿主：宿主拉起钩子的 shell 把一切失败报成 1（PowerShell 的 `-Command` 就是这样，2026-12-16 实测 Codex 0.171.0 在 Windows 上经它拉起）。在列出的平台上，`exit2.blocks` 里的事件上退出码 2 的阻断改走 JSON（`block` 为 `json` 时），并在标准错误上留一行说明；`block` 为 `exit2` 的宿主没有办法，照旧 |
| `plainStdoutContext` | 事件数组 | 退出码 0 的纯文本标准输出在哪些事件上算上下文 |
| `maxOutputBytes` | 正整数 | 宿主消费钩子输出的字节上限，缺省不限。超过上限的输出宿主不消费，入口照常交付输出并在标准错误上留一行说明，不代为截断 |

## 6. 证据

`verified` records the host version, retrieval date, and public sources used for the profile. When a host changes, update the public evidence and then update the profile.
