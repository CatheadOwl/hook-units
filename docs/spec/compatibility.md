---
description: "Public compatibility policy for hook-units v1"
---

# 兼容性与弃用策略（v1）

hook-units 的跨语言公共边界是子进程加 JSON 的应用协议。它不是 ABI。ABI 规则
只有在未来提供进程内或 native SDK 时才单独制定。

## 公共面

以下内容属于可依赖契约。

- manifest schema 和字段语义
- CLI 命令、选项、安全闸、写锁与退出码
- versioned JSON reports 与 `hook-units/error-report@1`
- runtime stdin、stdout、stderr、超时和退出码翻译
- host profile 的阻断与 cwd 能力保证
- registry、receipt 和 `contentDigest` 的可见语义

## v1 兼容规则

1. 同一主版本只新增可选字段。既有字段的类型、必填性、含义和安全语义不变。
2. 未知的可选顶层字段可以忽略。已知字段必须严格校验。
3. 缺字段、类型错误、未知 schema、未知 operation 和 operation payload 缺失都
   是协议错误，不能解释成空结果。
4. 没有共同版本或宿主不能满足声明的安全能力时显式失败，不做隐式降级。
5. 消费者对未知枚举值保守处理，保留退出码和 stderr 的兼容诊断。
6. 删除字段或改变枚举含义时使用新的协议主版本。被删除的字段和枚举值不再
   复用原含义。

## 版本字段

- manifest 使用 `formatVersion`。
- general runtime envelope 使用 `contractVersion: 1`。
- CLI report 使用 schema ID，例如 `hook-units/plan-report@1`。
- SDK RuntimeContext 使用自己的 `version: 1`，并且只在调用方显式注入时出现。

实现版本可以独立发布。协议主版本只在公共形状或语义不兼容时增加。

## 弃用

清单或报告可以带 `deprecated` 信息。v1 只提示，不自动删除或改变原行为。弃用
应包含 `since`，可以附带 `removeAfter`、`replacement` 和迁移消息。至少保留一个
兼容窗口后，才可以在新的协议主版本中移除。

## 能力与完整性

`capabilities.blocking` 和 `capabilities.cwd` 是 v1 已定义的能力组。安全单元
声明硬要求，宿主无法证明时在落盘前给出 `capability-unavailable`。general 运行时
缺少 cwd 时给出 `unknown-cwd`，不回退到 `process.cwd()`。

`RuntimeContext` 和 `contentDigest` 是可选元数据。RuntimeContext 不授予 provider
额外写入权限。摘要用于替换检测和诊断，v1 不把摘要变化自动升级成执行阻断，
也不把摘要当签名。

## 兼容性测试最低集

- 旧消费者读取新增可选字段
- 新消费者读取兼容的旧报告
- 缺字段、错误类型、未知 schema 与错误 operation payload
- `protocol-error`、`report-invalid`、退出码和 stderr 的映射
- 阻断能力不足与 cwd 缺失时的 fail-closed
- provider 文件替换后的 `contentDigest` 诊断

## 消费者接入步骤

消费者先按 `schema` 或 `contractVersion` 选择 v1 解析器，再校验已知字段的类型和
operation 专属 payload。未知的可选字段可以保留或忽略，不能把缺字段、类型错误、
未知 schema 或 payload 不完整解释为空结果。

读取 CLI 报告时至少保留以下信息：

- `operation`、`status` 和 `schema`
- `manifests`
- `requestedTargets`、`effectiveTargets`、`skippedTargets`
- operation 对应的 `changes`、`conflicts`、`rows` 或 `results`
- `summary`、`verdicts` 以及错误 envelope 中的 `error`

调用方应把 `status: error`、`protocol-error` 和 `report-invalid` 作为失败路径，
同时保留进程退出码与 stderr 供诊断。`status: ok` 的报告如果携带 `error`，同样应
视为无效报告。目标集合必须按请求、实际处理和跳过分别展示，不能用空数组推断
“全部已收敛”。

读取 runtime envelope 时，先确认 `contractVersion: 1`。安全单元声明的
`capabilities.blocking` 与 `capabilities.cwd` 必须由宿主满足，缺失时应失败关闭。
`context` 与 `contentDigest` 是可选元数据，不改变 v1 的判定结果。

发布面中的 `test/fixtures/` 提供了最小报告和运行时样本。跨仓消费者应把这些样本
复制到自己的 CI，至少验证新增可选字段仍被旧解析器接受，以及坏报告不会被当成空
结果。
