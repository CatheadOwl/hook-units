---
description: "Specification of the unit format v1 — the manifest file, every unit field, the two matcher forms, the run line and its placeholders, scopes, host overrides, and the verdict codes the validator emits"
---

# 单元格式 · 规范（v1）

机器可读的 schema 在 `schema/hook-units.schema.json`，本文写 schema 表达不了的那部分。校验与翻译读的是宿主档案，见[宿主档案](host-profile.md)。

## 1. 清单

一个提供方一份清单，文件名约定 `hook-units.json`，UTF-8 的 JSON。顶层只有三个字段：

| 字段 | 取值 | 含义 |
|---|---|---|
| `formatVersion` | 恒为 `1` | 格式版本 |
| `provider` | `^[a-z0-9][a-z0-9._-]*$` | 提供方的名字，也是它所有单元 `id` 的前缀 |
| `units` | 数组，至少零项 | 单元 |

## 2. 示例

```json
{
  "formatVersion": 1,
  "provider": "md-harness",
  "units": [
    {
      "id": "md-harness/md-description",
      "event": "PostToolUse",
      "match": { "tools": ["Edit", "Write"] },
      "run": ["{node}", "{provider}/skills/md-description/scripts/md-description.mjs"],
      "timeoutMs": 5000
    },
    {
      "id": "md-harness/ukp-inbox",
      "event": "SessionStart",
      "run": ["{node}", "{skills-root}/ukp/scripts/ukp-inbox.mjs"],
      "timeoutMs": 5000,
      "hosts": ["zcode"]
    }
  ]
}
```

## 3. 单元字段

| 字段 | 必填 | 缺省 | 含义 |
|---|---|---|---|
| `id` | 是 | | `<提供方>/<名字>`，全小写。名字部分匹配 `^[a-z0-9][a-z0-9._-]*$` |
| `event` | 是 | | 事件名，Claude Code 的写法，例如 `PreToolUse` |
| `run` | 是 | | 参数数组。第一项是可执行文件或占位符，其余是参数。不经 shell |
| `title` | 否 | | 给人看的标题 |
| `match` | 否 | 匹配该事件的全部发生 | 见第 4 节 |
| `protocol` | 否 | `general` | `general` 按[运行时公共契约](runtime-contract.md)编程；`native` 表示脚本自己说目标宿主的方言，入口只转交 |
| `timeoutMs` | 否 | `10000` | 提供方命令的预算，整数毫秒 |
| `onError` | 否 | `continue` | 失败时放行还是阻断 |
| `enabled` | 否 | `true` | `false` 的单元被校验但不落盘；已落盘的被撤回 |
| `scope` | 否 | `user` | `user` 落在用户级载体，`project` 落在项目级载体 |
| `hosts` | 否 | 不限定 | 这条单元只落到列出的宿主 |
| `overrides` | 否 | 无 | 按宿主的显式覆盖，键是宿主 `id`，值可以含 `match`、`run`、`timeoutMs`、`onError` |
| `requires` | 否 | 无 | 对宿主能力的硬要求，v1 支持 `blocking: true` 与 `cwd: "known"` |
| `deprecated` | 否 | 无 | 弃用元数据，含必填的 `since`，可选 `removeAfter`、`replacement`、`message` |

语义规则：

- `id` 的前缀必须等于 `provider`。
- 同一份清单内 `id` 唯一。同一台机器上，已登记的清单之间 `id` 也唯一，由注册表在 `apply` 时检查。
- `overrides` 里的字段覆盖单元的同名字段，只对那一个宿主生效。
- `scope` 是单元的属性，不是命令的参数。一份清单里可以混有两种作用域的单元；落盘时按作用域分别处理，`project` 作用域需要给出项目目录。
- `general` 协议的入口始终要求非空 cwd。`requires.blocking: true` 还要求宿主对该事件声明 `capabilities.blocking.guarantee: "guaranteed"`，且事件列在 `capabilities.blocking.events` 中。`requires.cwd: "known"` 要求宿主声明已知的 cwd 来源。能力缺失给出 `capability-unavailable`，不降级为警告。
- `deprecated` 在 v1 只产生 `deprecated` 信息结论，不自动删除或改变执行语义。提供方应先发布替代单元并保留迁移窗口。`removeAfter` 是计划移除版本，真正移除字段或单元要走新的格式主版本或明确的兼容性裁定。

## 4. matcher 的两种写法

- **`match.tools`**：Claude Code 工具名的数组，非空。可移植。落到某个宿主时，每个工具名经该宿主档案的 `tools` 表翻译成匹配记号，取并集后用 `|` 连接。宿主不认识其中某个工具名时，结论是 `tool-unsupported`。
- **`match.pattern`**：一条字符串。只含字母、数字、下划线、连字符、空格、逗号、竖线时，按“精确名或列表”解释，每个记号的检查方式与 `tools` 相同。否则它是正则，只在运行时按通用工具名匹配的宿主上可用，并且必须能编译。
- 两个都不写，匹配该事件的全部发生。`match.pattern` 写 `*` 与不写相同。两个都写是 schema 错误。
- 非工具事件上的 matcher 也用 `pattern` 的列表写法，例如 `SessionStart` 上的 `"startup"`。

## 5. `run` 与占位符

`run` 的每一项里可以出现 `{名字}` 形式的占位符。

| 占位符 | 解析时机 | 含义 |
|---|---|---|
| `{node}` | 落盘与运行 | 运行本项目的 node 可执行文件；用户配置的 `anchors.node` 优先 |
| `{provider}` | 运行 | 清单所在的目录 |
| `{project_dir}` | 运行 | 信封里的 `cwd` |
| `{home}` | 运行 | 用户主目录 |
| `{<名字>}` | 运行 | 用户配置 `anchors` 里的同名锚点，例如 `{skills-root}` |

不在表里、也不在用户配置里的占位符，结论是 `placeholder-unknown`。路径分隔符统一写 `/`。

## 6. 校验结论

校验对每个“单元 × 目标宿主”给出零条或多条结论。

| `code` | 级别 | 含义 |
|---|---|---|
| `schema-invalid` | error | 不符合 schema 或第 3 节的语义规则 |
| `duplicate-id` | error | 同一份清单内 `id` 重复 |
| `host-not-allowed` | info | 单元的 `hosts` 不含这个宿主，不落盘 |
| `event-unsupported` | error | 宿主没有这个事件 |
| `tool-unsupported` | error | 宿主的工具词表里没有这个工具名 |
| `matcher-invalid` | error | 正则编译不过 |
| `matcher-untranslatable` | error | 正则写法的 matcher 落不到按原生工具名匹配的宿主 |
| `matcher-not-applicable` | error | 宿主在这个事件上不做匹配，单元声明的 matcher 无法表达 |
| `matcher-semantics` | warning | 能落，但宿主的匹配语义与 Claude Code 不同（例如全串锚定） |
| `timeout-out-of-range` | error | 超出宿主对该事件的上限或下限 |
| `policy-unexpressible` | error | 单元要求 `onError: "block"`，宿主或事件不支持 |
| `scope-unsupported` | error | 宿主没有这个作用域的载体 |
| `placeholder-unknown` | error | 第 5 节之外的占位符 |
| `runtime-unmapped` | error | 单元是 `protocol: "general"`，宿主档案没有运行时映射 |
| `capability-unavailable` | error | 单元声明的宿主能力没有得到保证 |
| `deprecated` | info | 单元带有弃用元数据，仍按原语义校验和落盘 |
| `trust-required` | info | 条目已经落盘，但宿主要等用户在它自己的界面里信任之后才运行它；声明一变要重新信任。只在载体的 `admission` 为 `trust` 时出现 |
| `scope-skipped` | info | 单元自己的作用域与这一轮的作用域不同，这一轮不落盘 |
| `carrier-reformatted` | info | 载体原本不是规范格式（两空格缩进加结尾换行），这次写入把它规整了 |
| `install-conflict` | error | 这份清单已经按另一个作用域或项目目录登记。整轮零写入，先 `remove` |
| `write-refused` | error | 本轮会触及的载体不在系统临时目录之下，而命令没有带 `--allow-real-carriers`。整轮零写入 |
| `lock-busy` | error | home 级写锁被别的 hook-units 进程占着，等待超时（serialized-write rule）。整轮零写入 |
| `disabled` | info | 单元被停用，不落盘 |

错误分两类。`schema-invalid`、`duplicate-id`、`matcher-invalid` 说明清单本身坏了，`install-conflict` 说明登记项与这一轮的要求相抵触，`write-refused` 说明写入被安全闸拦下，`lock-busy` 说明写锁被别的进程占着。带这几类结论的轮次整轮零写入。其余 `error` 是宿主映射类的，只影响该单元在该宿主上的落盘，逐条报告，同一轮里其余单元照常处理。
