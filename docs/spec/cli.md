---
description: "Specification of the hook-units CLI v1 — commands, flags, defaults, exit codes and the --json output shapes for check, plan, apply, remove, converge, list, exec and profile; output is English"
---

# CLI · 规范（v1）

可执行入口是 `bin/cli.js`，经 `node bin/cli.js <命令>` 调用；作为包安装后命令名是 `hook-units`。输出一律英文。命令分两组：面向人的六条，面向宿主的一条运行时入口。

## 1. 命令

| 命令 | 作用 | 写盘 |
|---|---|---|
| `check <清单…> [--host <id>…] [--json]` | 按目标宿主校验每条单元，输出结论 | 否 |
| `plan <清单…> [--host <id>…] [--scope user\|project] [--project <dir>] [--json]` | 算出将要发生的增、改、撤与冲突 | 否 |
| `apply <清单…> [同 plan] [--dry-run] [--allow-real-carriers] [--json]` | 登记清单并落盘 | 是，除非 `--dry-run` |
| `remove <清单…> [--host <id>…] [--scope user\|project] [--project <dir>] [--allow-real-carriers] [--json]` | 注销清单并撤回它的单元。不校验清单，清单文件读不出来也能注销 | 是 |
| `converge [--host <id>…] [--scope user\|project] [--project <dir>] [--dry-run] [--allow-real-carriers] [--json]` | 不接清单路径：逐条重新应用注册表里的每份登记项，各按它记录的宿主、作用域与项目目录（对每份的语义与 `apply` 完全相同，含 keep/update/恢复/撤回与 `edited` 冲突判定表）。`--host`/`--scope`/`--project` 只是筛选器，收窄处理哪些登记项。清单缺失或读不出来的登记项得一条 `manifest-missing` / `manifest-unreadable` 错误结论：该登记项不动、不撤任何条目，其余登记项照常收敛，整轮退出码计 1 | 是，除非 `--dry-run` |
| `list [--host <id>…] [--scope user\|project] [--project <dir>] [--json]` | 逐单元报告期望态、落盘态与回执态。不带 `--scope` 时列出全部登记项 | 否 |
| `profile <id> [--json]` | 打印一份宿主档案 | 否 |
| `exec --host <id> --unit <id>` | 运行时入口。读宿主原生的标准输入，拉起提供方，翻回宿主要的样子 | 否，永不 |

## 2. 缺省与覆盖

- `--host` 省略时，取用户配置的 `hosts`；配置里没有 `hosts` 或是空数组时，取所有具备该作用域载体的宿主。
- `--scope` 缺省 `user`。`project` 作用域必须给 `--project <dir>`，缺省取当前目录。
- **converge 的缺省不同。** 它从注册表取输入，不接清单路径，也没有作用域与宿主的缺省值：不带 `--scope` 时处理所有作用域的登记项，不取配置的 `hosts`。`--host`/`--scope`/`--project` 只筛选登记项：`--host` 命中登记项记录的任一宿主即选中该登记项，选中的登记项仍按它记录的全部宿主重新应用（converge 永不把宿主从登记项上摘掉）；`--scope project` 需配 `--project <dir>`（缺省当前目录）并只选中登记在那个目录的登记项；`--project` 不带 `--scope project` 是用法错误；`--host` 给出未知宿主同样是用法错误。
- 用户配置在 `~/.hook-units/config.json`，形如 `{ "version": 1, "anchors": { "node": "…", "<名字>": "<路径>" }, "hosts": ["zcode", "codex"] }`。环境变量 `HOOK_UNITS_HOME` 覆盖 `~/.hook-units`，`HOOK_UNITS_USER_HOME` 覆盖用户主目录。两个覆盖只给测试用。
- 清单路径可以是相对路径，登记时解析成绝对路径。
- **安全闸。** `apply`（不带 `--dry-run`）、`remove` 与 `converge`（不带 `--dry-run`）在任何写入之前检查本轮会触及的每一个载体。只要有一个不在系统临时目录之下，整轮零写入，给出 `write-refused`。`converge` 在整轮开头一次检查全部选中登记项会触及的载体。往真实的宿主配置上落盘必须显式带 `--allow-real-carriers`，并由调用方承担授权与信任责任。`check`、`plan`、`list`、`profile`、`exec` 只读，不受它约束。
- **写锁。** 非干跑的 `apply`、`remove` 与 `converge` 整轮持一把 home 级写锁（the serialized-write rule，判定细节见[注册表与合并法](registry-and-merge.md)第 5 节）。converge 的枚举登记项、安全闸与逐份落盘全部在同一把锁内，是一次写轮；`--dry-run` 不持锁、零写入。

## 3. 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功。`check` 没有任何 `error` 级结论；落盘类命令没有遇到坏清单，也没有冲突（converge 的每个选中登记项都有清单可读）。宿主映射类的 `error`（例如该宿主没有这个事件）不改变 `apply` 与 `remove` 的退出码，相关单元不落盘并逐条报告 |
| 1 | 用法错误；`check` 有 `error` 级结论；`apply` 遇到坏清单（`schema-invalid`、`duplicate-id`、`matcher-invalid`、`install-conflict`），或写入被安全闸拦下（`write-refused`），或写锁被别的进程占着、等待超时（`lock-busy`）。这些情况下整轮零写入。converge 有任一登记项的清单缺失或读不出来（`manifest-missing`、`manifest-unreadable`）同样计 1——该登记项零写入、零撤回，其余登记项照常收敛 |
| 2 | 落盘之后有需要人处理的状态：冲突、同 `id` 双份（`apply`、`remove`、`converge`；converge 里坏清单记 1 优先于冲突记 2） |

`exec` 的退出码按翻译结果给出，不在这张表里；只有一处例外：查不到单元时退出 1，见第 5 节。

## 4. `--json` 的形状

- `plan`、`apply`、`remove`，以及 `plan` 与 `apply` 读不出清单时：`{ "schema": <编号>, "verdicts": [结论…], "changes": [变更…], "conflicts": [冲突…] }`。三份报告按命令各带一个编号：`hook-units/plan-report@1`、`hook-units/apply-report@1`、`hook-units/remove-report@1`（the report is versioned for orchestration clients）；读不出清单的报告带同一个编号。`remove` 以注册表为准、不读清单，报告恒带号。
- `check`：`{ "verdicts": [结论…] }`，没有后两项。
- 结论：`{ "unit", "host", "level", "code", "message" }`，取值见单元格式规范第 6 节。converge 另有两个该词表之外的 error 级结论码：`manifest-missing`（登记项记录的清单文件不在了）与 `manifest-unreadable`（在但读不出来或解析不了）；`unit` 装清单路径，`host` 为 `*`。
- 变更：`{ "unit", "host", "scope", "action" }`，`action` 取 `add`、`update`、`remove`、`keep`。`changes` 只列真正写上盘的变更：一轮里某份载体的写入被复读守卫拒绝（`race` 冲突）时，本轮为该载体记下的变更全部撤回，输出里只剩那条 `race` 冲突。
- 冲突：`{ "unit", "host", "scope", "kind", "message" }`。
- `converge`：`{ "schema": "hook-units/converge-report@1", "verdicts": [整轮级结论…], "results": [登记项结果…], "summary": { "installs", "withErrors", "withConflicts", "exitCode" } }`。`verdicts` 只装整轮级的结论（`write-refused`、`lock-busy`；安全闸或写锁被拦时 `results` 为空、`summary.installs` 为 0）。`results` 每项是身份字段加 `apply` 对一份清单的那套形状：`{ "manifest", "scope", "project"?, "hosts", "verdicts", "changes", "conflicts" }`，`hosts` 是登记项记录的宿主；`manifest-missing` / `manifest-unreadable` 装在该登记项的 `verdicts` 里，它的 `changes` 与 `conflicts` 为空。`summary` 给编排器映射注意力用：`installs` 是处理的登记项数，`withErrors` 是有 error 级结论的登记项数，`withConflicts` 是有冲突的登记项数，`exitCode` 与进程退出码一致。注册表为空（或筛选后没有命中的登记项）是干净空转：`results` 为空、`installs` 为 0、退出码 0，不是错误。
- `list`：`{ "schema": "hook-units/list-report@1", "rows": [...] }`，逐单元一行，含 `desired`（在不在已登记的清单里）、`live`（载体里的条目）、`base`（回执里有没有）、`state`。`state` 在判定表词汇（`keep`、`add`、`update`、`remove`、`recovery`、`pristine`、`nothing`、`duplicate`、`edited-conflict`）之外还有一个值 `unregistered`：条目在载体里、解析得出本系统身份（`exec --host <宿主> --unit <id>`），但该宿主与作用域没有对应的登记项。这样的行 `desired` 为假、`live` 为真，`note` 给出处置提示——重新应用声明它的清单以再登记，或经宿主自己的界面撤掉它（`remove` 以注册表为准，够不到未登记的条目）。孤儿扫描只看 `list` 点得到名的载体：目标宿主的 user 载体、`--scope project` 点名的项目载体，以及全部作用域都列出时各登记项目录的项目载体。孤儿是陈述不是失败：`list` 只读，退出码不因孤儿改变，除用法与注册表错误外恒为 0。

## 5. 运行时入口的约定

`converge` and `list` are orchestration-facing commands, and the `plan`, `apply`, and `remove` reports are versioned for orchestration clients.五份 JSON 报告都带 `schema` 编号。编排器把编号钉在自己的桥上，认不出的编号一律算失败、不猜；加字段不换号，改名或改含义才换号。

- 只读三个文件：注册表、清单、宿主档案。不写任何东西。
- 内部出错不得抛出未捕获的异常。按单元的 `onError` 给宿主结论，并在标准错误上留一行 `[hook-units]` 开头的说明。
- 单元在注册表里找不到，或清单已经不在、读不出来，入口查不到它的 `onError`，就不替它翻译：退出码 1，标准错误留一行点名是哪一个 `id`。解析的过程中入口自己出了错、单元还不知道的时候（例如注册表读不出来），同样退出 1，理由是一行 `[hook-units] internal error: …`，这时点不了名。宿主把这两种都当作一次钩子失败，按落盘条目上自己的失败策略处置：由 `onError: "block"` 落下来的条目被拦，放行类的条目照旧放行。This fail-closed behavior keeps a blocking unit from silently allowing work when its registration or manifest is unavailable.
