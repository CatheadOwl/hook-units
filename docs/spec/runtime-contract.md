---
description: "Specification of the runtime contract v1 — the stdin envelope, environment variables and output forms a provider's hook script sees and produces, anchored on Claude Code's public command-hook contract with documented extensions"
---

# 运行时公共契约 · 规范（v1）

本文是实现基线：提供方的脚本只对本文编程，宿主的差异由运行时入口在两头翻译。

## 1. 总则

- 提供方的命令由 `hook-units exec --host <宿主> --unit <id>` 拉起。提供方不知道宿主是谁，除非显式读 `host` 段。
- 输入是标准输入上的一个 JSON 对象，形状取 Claude Code 公开文档里的命令钩子契约，加两处本文定义的扩展。
- 输出是退出码，加标准输出上的一个 JSON 对象，或标准错误上的理由。同样取 Claude Code 的形状。
- 单元声明 `protocol: "native"` 时不适用本文：入口原样转交标准输入、标准输出、标准错误与退出码，只负责身份与超时。

## 2. 输入信封

**契约版本。** 公共协议入口总是写出 `contractVersion: 1`。它是入口声明自己产生的公共信封版本，不是宿主版本。提供方必须忽略自己不认识的可选字段。v1 只允许新增可选字段，改变必填字段、字段类型或既有字段含义时要发布新的契约主版本。

**公共字段。** 所有事件都带，宿主没有提供的字段省略。

| 字段 | 类型 | 含义 |
|---|---|---|
| `hook_event_name` | string | 事件名，Claude Code 的写法，例如 `PreToolUse` |
| `session_id` | string | 会话标识 |
| `cwd` | string | 当前工作目录。`general` 协议必须提供非空值 |
| `transcript_path` | string | 转录文件路径 |
| `permission_mode` | string | 权限模式 |
| `agent_id`、`agent_type` | string | 钩子在子代理里触发时的标识与类型 |
| `prompt_id` | string | 当前提示的标识 |

**能力。** 宿主档案可以给出 `capabilities`，入口把它原样放进公共信封。v1 只定义两个能力组。

```json
{
  "contractVersion": 1,
  "capabilities": {
    "blocking": { "guarantee": "guaranteed", "events": ["PreToolUse"] },
    "cwd": { "source": "envelope", "required": true }
  }
}
```

`blocking.guarantee` 取 `guaranteed`、`best-effort` 或 `unknown`，`events` 列出能可靠阻断的通用事件。`cwd.source` 说明已知工作目录来自公共信封、宿主原生字段，或未知，`required` 表示宿主在每次调用都应提供它。声明 `requires.blocking` 或 `requires.cwd` 的单元只会落到满足对应能力的宿主，缺少保证时给出 `capability-unavailable` 并拒绝该单元。所有 `general` 单元在入口处都要求非空 cwd，缺失时返回 `unknown-cwd`，不会用 `process.cwd()` 猜测。

**RuntimeContext。** SDK 调用方可以在信封的可选 `context` 字段提供版本化的 RuntimeContext。其形状与注入规则见 [SDK RuntimeContext](runtime-context.md)。CLI exec 默认不注入它。`context` 描述 home、profiles、registry、filesystem、lock、clock 的边界，不改变顶层 `capabilities` 的含义，也不把可写句柄传给 provider。

**内容摘要。** 入口可以在信封的可选 `contentDigest` 字段提供上次成功落盘登记的 manifest、provider 和 unit 的 SHA-256 摘要。`list`、`apply` 和 `converge` 会在运维路径计算当前摘要并报告变化。

```json
{
  "contentDigest": {
    "algorithm": "sha256",
    "manifest": "sha256:<hex>",
    "provider": "sha256:<hex>",
    "unit": "sha256:<hex>"
  }
}
```

摘要是可验证的诊断元数据。provider 摘要覆盖清单 `run` 中以 `{provider}` 指定的文件，unit 摘要还包含该 unit 的规范化声明。v1 不因摘要变化阻断执行，调用方可以把当前摘要与注册表登记的摘要比较。

**事件特有的字段。**

| 事件 | 字段 |
|---|---|
| `PreToolUse`、`PermissionRequest`、`PostToolUse`、`PostToolUseFailure` | `tool_name`、`tool_input`、`tool_use_id`；`PostToolUse` 与 `PostToolUseFailure` 另有 `tool_response` |
| `UserPromptSubmit` | `prompt` |
| `SessionStart` | `source`，取 `startup`、`resume`、`clear`、`compact`、`fork`、`new` 之一 |
| `Stop` | `stop_hook_active`、`last_assistant_message`（宿主提供时） |

**工具名与工具参数。** `tool_name` 恒为 Claude Code 的工具名：`Bash`、`Edit`、`Write`、`Read`、`Grep`、`Glob`、`Agent`、`WebFetch`、`WebSearch`、`AskUserQuestion` 等。宿主的工具名由入口映射，例如 Codex 的 `shell` 报成 `Bash`，Gemini CLI 的 `run_shell_command` 报成 `Bash`。一次调用涉及多个文件的补丁类工具，只要含修改、删除或移动就报成 `Edit`，全部为新建时报成 `Write`。

`tool_input` 在单文件工具上与 Claude Code 同形：`Write` 带 `file_path` 与 `content`，`Edit` 带 `file_path`、`old_string`、`new_string`、`replace_all`，`Bash` 带 `command`。`file_path` 恒为绝对路径。

**扩展一：`tool_profile`。** 形状取 Agent Plugins 规范 1.1.0 工作草案里的可移植工具画像。入口在能确定工具类别时给出：

```json
{ "tool_profile": { "name": "file.modify", "input": { "operations": [ { "kind": "edit", "path": "D:/work/src/a.ts" } ] } } }
```

| `name` | `input` | 由哪些工具得出 |
|---|---|---|
| `shell` | `{ "command" }` | `Bash`、`PowerShell` |
| `file.read` | `{ "path" }` | `Read` |
| `file.modify` | `{ "operations": [ … ] }` | `Edit`、`Write`，以及归一进来的补丁类工具 |
| `mcp` | `{ "name", "arguments" }` | MCP 工具 |
| `web.fetch` | `{ "url" }` | `WebFetch` |
| `web.search` | `{ "queries": [ … ] }` | `WebSearch` |

`operations` 的每一项是 `{ "kind": "edit" 或 "write" 或 "delete", "path" }`，或 `{ "kind": "move", "from", "to" }`。路径恒为绝对路径。单文件工具给一项；补丁类工具按补丁头给多项，一次调用里的新建、修改、删除、移动并列。只关心“刚写了哪些文件”的脚本只读这一个字段。类别判定不了时不给 `tool_profile`。v1 不提供工具结果侧的画像。`WebSearch` 的参数是单个 `query`，入口把它归一成一项：`{ "queries": [query] }`。

**扩展二：`host` 段。** 原样保留宿主自己的值，供确实需要原生细节的脚本显式读取：

```json
{ "host": { "id": "codex", "event": "PostToolUse", "tool_name": "apply_patch", "tool_input": { "command": "*** Begin Patch\n…" } } }
```

除此之外，宿主载荷里公共契约没有列出的字段原样保留，脚本不应依赖它们。

## 3. 环境变量

- 继承宿主传给钩子的环境。
- `CLAUDE_PROJECT_DIR` 保证存在。宿主自己给了就用宿主的，否则取信封里的 `cwd`。
- 入口另给三个变量：`HOOK_UNITS_HOST`、`HOOK_UNITS_UNIT_ID`、`HOOK_UNITS_CWD`。
- 宿主私有的变量（例如 `ZCODE_PROJECT_DIR`、`GEMINI_PROJECT_DIR`）没有保证，脚本不要依赖。

## 4. 输出

| 形式 | 含义 |
|---|---|
| 退出码 0，标准输出为空 | 没有结论 |
| 退出码 0，标准输出是一个 JSON 对象 | 结构化结论，见下表 |
| 退出码 0，标准输出是纯文本 | 在 `SessionStart` 与 `UserPromptSubmit` 上作为上下文注入；其它事件上忽略 |
| 退出码 2，标准错误有文字 | 阻断，标准错误作为理由 |
| 其它退出码、超时、启动失败 | 失败。按单元的 `onError` 处置，缺省放行 |

标准输出上只能有这一个 JSON 对象，前后只允许空白。

**结构化结论的字段。**

| 字段 | 位置 | 取值 | 适用事件 |
|---|---|---|---|
| `continue` | 顶层 | 布尔。`false` 结束当前回合 | 全部 |
| `stopReason` | 顶层 | 字符串，`continue` 为 `false` 时给用户看的话 | 全部 |
| `systemMessage` | 顶层 | 字符串，给用户的告警 | 全部 |
| `decision`、`reason` | 顶层 | `"block"` 加理由 | `UserPromptSubmit`、`PostToolUse`、`Stop` 等支持阻断的事件 |
| `hookSpecificOutput.hookEventName` | 嵌套 | 字符串，必须等于本次的事件名 | 有 `hookSpecificOutput` 时必填 |
| `hookSpecificOutput.additionalContext` | 嵌套 | 字符串，注入上下文 | 多数事件 |
| `hookSpecificOutput.permissionDecision` | 嵌套 | `allow`、`deny`、`ask` | `PreToolUse` |
| `hookSpecificOutput.permissionDecisionReason` | 嵌套 | 字符串，`deny` 时必填 | `PreToolUse` |
| `hookSpecificOutput.updatedInput` | 嵌套 | 对象，整体替换工具参数 | `PreToolUse` |
| `hookSpecificOutput.decision.behavior` | 嵌套 | `allow` 或 `deny`，另可带 `message` | `PermissionRequest` |

**翻译到各宿主时的去向。** 入口按下表翻译，逐宿主的细则在各自的宿主档案里。

| 公共契约 | ZCode、Codex、Claude Code | GitHub Copilot | Gemini CLI |
|---|---|---|---|
| `hookSpecificOutput.permissionDecision` 及理由 | 原样。Codex 另要求 `deny` 带非空理由 | 提到顶层 | 翻成顶层 `decision`（`allow`、`deny`）与 `reason`；`ask` 无法表达 |
| `hookSpecificOutput.updatedInput` | 原样 | 提到顶层并改名 `modifiedArgs` | 翻成 `hookSpecificOutput.tool_input`，语义是合并而非替换 |
| `hookSpecificOutput.additionalContext` | 原样 | 提到顶层 | 原样，事件名换成本地的 |
| 顶层 `decision: "block"` | 原样 | 原样 | `AfterAgent` 上改用退出码 2 |
| `hookSpecificOutput.decision.behavior` | 原样 | 翻成顶层 `behavior`、`message` | 没有对应事件 |

表达不了的部件不静默丢：入口在标准错误上留一行说明，并按单元的 `onError` 处置或降级。宿主不认识的键一律不写入，因为 ZCode 与 Codex 会因此判整条输出无效。宿主对钩子输出有字节上限的（宿主档案的 `maxOutputBytes`），超限的输出宿主不消费，入口照常交付输出，只在标准错误上留一行说明，不代为截断。

## 5. 超时与失败

- 单元的 `timeoutMs` 是提供方命令的预算。入口到点杀掉提供方及其进程树，再按 `onError` 给宿主一个结论。
- 注册到宿主的超时是 `timeoutMs` 加上入口自己的开销余量。宿主的超时单位不是毫秒时向上取整。
- `onError: "continue"`（缺省）表示放行；`onError: "block"` 表示阻断。宿主或事件不支持阻断时，落盘前的校验会报出。

## 6. 适用边界

- 只覆盖命令型钩子。Claude Code 的 HTTP、提示词、子代理、MCP 工具四种处理器不在公共契约里。
- 单宿主专有的能力（例如 Claude Code 的 `defer`、`terminalSequence`）不在公共契约里，脚本需要时读 `host` 段并自己承担不可移植的后果。
