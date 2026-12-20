# M2 Group B 与 WIN-SYNC-01 独立 QA 验收报告

- 日期：2026-12-20（Windows 本机；复跑与完整性核对于 20:21 +08:00 前完成）。
- 负责人：独立 QA（Sol；PMO 指定角色 `gpt-6.1-sol`），标准 6 步 TDD 闭环第⑥步。
- 授权基线：Astra 签发 **APPROVED FOR QA**，`D:\Code\ipab-sync`，分支 `main`。
- 实测 HEAD：`0f5812ca4e957214940efa14b40e0a4e83d72491`（`0f5812c`）。
- 环境：Windows x64，Node `v26.13.1`，npm `11.20.0`；使用现有依赖与配置。
- 依据：[M2 剩余边界 Test Plan](../test-plans/m2-gc-and-fault-scheduling.md)、[原 M2 Test Plan](../test-plans/m2-sync-bundle.md)、[既有 M2 handoff](m2-sync-bundle.md)及本轮 Astra 批准的分套件串行口径。

## 1. 最终结论

**PASS — 仅限 M2 Group B 与 WIN-SYNC-01 的本轮批准验收范围。**

typecheck、build、core、local 均首次成功；App 独立连续三轮均 **2/2 PASS**，无失败后重试、无择优取样。Group B 的 B01–B10 与两项 Astra 回归全部通过。WIN-SYNC-01 在真实三工作台 Bundle E2E 中连续三轮通过 ready、notify、同步、回滚、重启及退出断言。

这不是整个 M2、真实 GC 或默认全套高并发验收通过，也不代表穷举全部故障调度。组 A、默认并行观测及 SDK 发版依赖按第 4 节继续开放。

## 2. 严格串行执行记录

先执行 `git rev-parse HEAD` 和 `git status --short`：HEAD 与批准版本一致，status 无输出；随后确认分支为 `main`。下面每条命令均在上一条成功退出后才启动；没有跨套件重叠，没有改变套件内部既有 Node runner 的调度。

| 顺序 | 命令 | 首次结果 / 退出码 | Node runner 实测计数 | runner duration_ms |
| --- | --- | --- | --- | --- |
| 1 | `npm run typecheck` | PASS / 0 | core 与全项目 TypeScript 检查均通过 | 不适用 |
| 2 | `npm run build` | PASS / 0 | TypeScript 构建通过 | 不适用 |
| 3 | `npm run test:core` | PASS / 0 | 84 tests，11 suites，84 pass | 611.3771 |
| 4 | `npm run test:local` | PASS / 0 | 30 tests，4 suites，30 pass | 155360.5116 |
| 5 | `npm run test:app`（第 1 轮） | PASS / 0 | 2 tests，1 suite，2 pass | 17374.4759 |
| 6 | `npm run test:app`（第 2 轮） | PASS / 0 | 2 tests，1 suite，2 pass | 17269.4956 |
| 7 | `npm run test:app`（第 3 轮） | PASS / 0 | 2 tests，1 suite，2 pass | 21053.3427 |

每次测试报告的 fail、cancelled、skipped、todo 均为 **0**。以上时间是 runner 自报耗时，不包含 npm 前置构建，不能当作整条命令墙钟时间或性能基线。

计数口径：**116 个不同测试 / 16 个不同 suites**；App 额外重复两轮后，**120 次测试执行 / 18 次 suites 执行，120 PASS、0 FAIL**。不是单次 `npm test` 的 120/120，也不是并行全套 PASS。

现有 scripts 自动完成其前置 build / build:bundle；未单独增加 QA 命令、测试参数、重试或超时覆盖。原 daemon/请求 **10s**、notify_scan 及 graceful stop **5s** 门禁保持不变；静态核对 `test/helpers/workbench-fixture.ts` 与 `test/app/sync-bundle-e2e.test.ts`，无改动。

## 3. 本轮覆盖证据

### 3.1 Local 与 Group B

local runner 的四套件分解：

| 套件 | 实测 PASS |
| --- | --- |
| M2 Group B fault-scheduling matrix | 12/12：B01–B10 + Astra Issue 1 / Issue 3 回归 |
| Dual-endpoint receipts、fault injection、rollback | 8/8 |
| Whole-state CAS 与 DAG closure keep-alive | 5/5 |
| ABI §4.1 UnixFS / CARv1 interoperability | 5/5 |

Group B 首次复跑的具体通过轨迹：

| 编号 | 通过断言的主要范围 |
| --- | --- |
| B01 | 同代旧回执竞争最多消费一次，原始 K 只安装一次，左右参数 |
| B02 | guarded stop(n) 先赢，阻止延迟原写并保留用户编辑，L/R 镜像 |
| B03 | ABA 后原写先赢，排队 stop 输，恢复 ok(n) 并安装原始 K，L/R 镜像 |
| B04 | S CID 不变仍恢复未决 Pending.round，旧回执 / ok(n) 参数 |
| B05 | 同旧状态结算 CAS 竞争不覆盖赢家进度与义务更新，两个顺序 |
| B06 | 连续三轮丢响应、重启及左右交替，依据原回执与 K 恢复 |
| B07 | 父缺失、类型变化、lift 冻结与兄弟成功，跨重启保留子义务 |
| B08 | 仅清除已确认范围义务；另一端未结算时保留 round；resolutions-only 可新开 clean round，左右在线镜像 |
| B09 | 父整体替换原子持久化目标、义务及 round，双 stop 后保留，合法观察才解除 |
| B10 | 服务故障、读中止、重启不伪造 ok/stop；损坏证据冻结 |
| Astra Issue 1 | 初次 probe 失败的 peer 不未经验证读取/结算；重试错绑 peer 被拒绝且不错误冻结 |
| Astra Issue 3 | 已持久化拓扑 JSON 的 null deviceId / malformed 损坏，在 partial-offline recovery 中被拒绝 |

core 的 84/84 包括形式反例、正向见证及静态纯度测试；本轮没有运行新的形式证明。既有 keep-alive 用例通过仅证明其自身的挂树、HEAD churn 与重启断言，**不构成组 A 的过期 / 清扫证据**。

### 3.2 WIN-SYNC-01 与三轮 App

每轮均首次通过两个用例：自包含 Bundle 静态检查；真实 Kernel 上三工作台 Bundle 导入、Trust gate、NDJSON 同步、notify_scan、受控回滚、重启、graceful stop（exit 0）。

三轮生成的 Bundle 完全一致：

- root CID：`bafybeibuqps6247o2tercrrntglkw6rgcfdw4zgevxxa6c3rwgvtkzmn5a`
- manifest CID：`bafybeif3ftin2ukiepue6l4oxeio7xoa6gk5p5ztkjel27g7beaqrncc4q`
- TID：`bafyreih6dqouekbhhaxm6vzlueav7k3dw37mxjmhsybbn5qzgv37mq57am`
- `entry.mjs`：187484 bytes；`sync-app.car`：188628 bytes，9 blocks。

E2E 子用例耗时依次为 13256.4692、13738.0671、17315.1344 ms；这是完整 E2E 用例的耗时，不是 notify_scan 单阶段耗时，未据此放宽 5s 门禁。旧 M2 handoff 中历史版本的 Bundle CID / 104 计数不作为本轮基线。

## 4. 未关闭边界与后续责任

1. **组 A：`M2-GC-A01–A09` 全部 `BLOCKED / NOT RUN`。** 本轮未建立相应实际到期、真实清扫、替代保护排除、活动引用生命周期及资源许可证据；未执行任何 A 组轮次。重启、HEAD 抖动、符号闭包与现有 G 标题均不能替代真实 GC 门禁。继续由 Kernel / Sync 与 PMO 按批准计划落实能力、时间窗口和许可，满足前提后再独立 QA。
2. **默认高并发 `npm test` 不登记 PASS。** Astra / PMO 提供的既有观测是 13 个 `ipab-kernel.exe` 同机并行、Windows 并发 I/O 争用背景下 `notify_scan` 5s 超时；本轮仅复跑批准的分套件序列，**未执行默认 `npm test`，未独立重现该并发观测**。登记为待归因的并发环境观测，不据此确证产品缺陷或认定 I/O 因果已证实；串行通过也不能关闭它。后续应在受控资源条件下保留失败证据并作并发归因，保持 10s / 5s 门禁，不失败后重试取最佳。
3. **临时 SDK tarball 继续保留。** `vendor/ipab-app-sdk-0.1.0.tgz` 仍由现有 manifest 引用，待 `ipab-sdk` 联合评审与正式发版后再替换，并复验依赖 / override。本轮没有升级、替换或写入该文件；SHA-256 前后相同：`a7634106ca7fc980d5d2f3f787d74ba15d5fbfc86058efba2a6118d8485b231e`。
4. 原 M2 handoff 的其他未穷举编解码、故障、跨会话单写者、任意回滚检测及 owner-controlled rollback 前提仍保留；本轮不扩大至跨机、公网身份或 OS 自启。

## 5. 完整性与交接

- 全部测试后再次 `git rev-parse HEAD` 与 `git status --short`：仍为授权 HEAD，工作区 clean。
- `.test-tmp` 无条目；进程表查询 `ipab-kernel.exe` 无返回条目。未停止其他使用者进程。
- 不修改源码、测试、配置、lockfile、vendor；只新增本报告。构建生成既有忽略产物，没有纳入提交。
- 未安装依赖、未更改 npm registry、未传 `--registry`、未 push、未 amend、未放宽门禁。
- 本报告采用纯文档 commit，附 Copilot co-author trailer；跨仓摘要与索引同步至 `D:\Code\ipab-kernel.worktrees\ipab-kernel-sync-pmo-setup` 的 `docs/handoffs/p1-sync-m2-group-b-qa-2026-12-20.md` / `HANDOFF.md`，另行纯文档提交，不 push。
