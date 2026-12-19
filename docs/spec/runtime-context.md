---
description: "Versioned SDK RuntimeContext projection injected into general provider envelopes"
---

# SDK RuntimeContext · 规范（v1）

`RuntimeContext` 是 SDK 调用方注入的稳定描述对象。它把运行时依赖的边界写成可序列化数据，便于内存中的 SDK 调用与独立 provider 进程使用同一份上下文。它不携带打开的文件、锁或时钟句柄。

## 1. 形状

```json
{
  "version": 1,
  "home": { "path": "<hook-units home>" },
  "profiles": { "host": "zcode", "profileVersion": 1 },
  "registry": { "path": "<home>/registry.json", "version": 1 },
  "filesystem": { "mode": "read-only" },
  "lock": { "path": "<home>/write.lock", "held": false },
  "clock": { "source": "system" }
}
```

`version` 是 RuntimeContext 自身的版本，当前为 `1`。六个依赖槽位在提供时必须是对象，SDK 可以注入额外的描述字段。`createRuntimeContext` 会填充默认路径与来源，调用方可以用 `home`、`profiles`、`registry`、`filesystem`、`lock`、`clock` 覆盖它们。直接注入时可以只提供需要的槽位。

## 2. 注入规则

- `hook-units exec` 不默认构造或暴露 RuntimeContext。SDK 调用方显式传入 `runShim({ context })`，或 resolver 返回 `context` 时，入口才把它放在输入信封的可选 `context` 字段。
- `runShim({ context })` 可以注入一个 `version: 1` 的 RuntimeContext。`resolveUnit` 返回的 `context` 也可作为默认注入值。
- `capabilities` 仍是信封顶层字段，由宿主档案提供。它与 `context` 并列，SDK 可以通过 `normalizeInput` 的 `capabilities` 选项提供测试用能力描述。
- `native` 单元保持原样转交，不注入 RuntimeContext。
- provider 必须忽略不认识的可选槽位和槽位字段。改变既有字段含义或把可选字段改为必填时，发布新的 RuntimeContext 主版本。

## 3. 稳定性

v1 只保证 `version` 与六个保留槽位的名称。槽位内部新增字段是向后兼容的，删除字段、改变字段类型或把路径从描述改成句柄需要新的版本。RuntimeContext 是 SDK 的可选诊断与依赖注入边界，不授予 provider 额外写入权限。写入仍由 CLI 的安全闸、写锁和宿主档案控制。
