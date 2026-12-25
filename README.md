# agy-codex-orchestrator

> **Antigravity (AGY) × Codex 协同工作流全局插件与 MCP 桥接层**
> 让 **AGY（Gemini）担任架构师、设计者、监控者与仲裁者**，让 **Codex（GPT）担任执行者与独立代码审查者**；每一次由 AGY 发起的执行与审查对话都**原生可见于 Codex Desktop App 的同一 Workspace / Project**，并内置**防 GPT 过度防御**与**防 Gemini × GPT 分歧不收敛**的确定性工程护栏。

---

## 核心特性

- **清晰的角色边界**：
  - **AGY（Gemini）**：架构调研、设计方案、锁定关键决策（`Locked Decisions`）、拆分 Task Packet、实时异步监控与偏航纠偏（`turn/steer`）、审批路由与终审交付。
  - **Codex Executor（`[AGY][Exec]`）**：在 `workspace-write` 沙盒（或可选隔离 Git Worktree）中精准实现与跑测。
  - **Codex Reviewer（`[AGY][Review]`）**：在同一 Workspace 下新开**独立只读线程**（`sandbox="read-only"`），按严格举证标准执行代码审查。
- **Codex Desktop App 同 Workspace 可见 + 人机无缝接力**：
  - 基于官方 **`codex app-server` JSON-RPC 2.0** 协议（而非会隐藏在侧边栏外的 `codex exec`），优先对齐本机 Codex App 内置 CLI 版本。
  - 通过 `project/list` → 幂等 `project/create` → `thread/start(cwd, projectId, threadSource="user")` → `thread/name/set` 自动归入与 AGY 相同的 Workspace Project。
  - Executor 和 Reviewer 每轮结束自动释放写锁。Monitor 默认跨轮保留写锁，可通过 `codex_thread_release` 手动交接。下次 `codex_task_continue` 会自动检测并同步用户新增消息。
  - 无活跃任务时自动闲置回收 `app-server` 子进程，避免长驻进程引发的 Refresh Token 失效与子 MCP 进程堆积。
- **三层防 GPT 过度防御（Anti-Over-Defense）**：
  - Executor 指令：信任内部类型不变量、Fail Fast、严格 YAGNI 与最小 Diff，禁止层层 `try/catch` 吞错和冗余防御样板。
  - Reviewer Schema：强制 `P0`/`P1` 必须附带 `file:line`、`evidence_type` 与具体 `repro_or_trace`，并主动检出 `over_defense` 膨胀。
  - 代码级自动降级（`convergence-guard.ts`）：缺少具体举证、空泛 "what-if" 假想、或指向本次 Diff 范围外存量代码的 `P1`，自动降级为 `P2`。
- **确定性有限步收敛（防 Gemini × GPT 扯皮不收敛）**：
  - **权威边界矩阵**：`Locked Decisions` 归 AGY（除非 Reviewer 给出可复现 `P0` 反例）；客观 Bug 以可执行测试一锤定音；风格偏好永不阻断。
  - **单调问题台账 + 增量复审（Delta-Only）**：第 2 轮起禁止在未改动的第 1 轮代码上移动球门新造 `P1`，程序级拦截重复提交已被架构师驳回的指纹。
  - **硬熔断 + 双向裁决卡**：超过最大修复轮次（默认 `2`，硬上限 `3`）、发生 `A → B → A` Diff 震荡、或反复争议时立即熔断，输出清晰对比裁决卡交由人类 10 秒拍板。

---

## 架构概览

```text
Antigravity (AGY / Gemini: Architect · Designer · Monitor)
   │  Rules (AGENTS.md) + Skills + Lightweight Hooks
   ▼
MCP Server: agy-codex-bridge (TypeScript / Node.js, Stdio)
   ├── Workspace Resolver  ──► project/list & idempotent project/create
   ├── App-Server Client   ──► JSON-RPC 2.0 + idle process recycle
   ├── Thread Monitor      ──► long-poll status + Watchdog (drift/thrash/stall)
   ├── Approval Router     ──► safe whitelist / high-risk escalate to user
   └── Convergence Guard   ──► evidence bar + delta ledger + circuit breaker
   │
   ▼  JSON-RPC 2.0 over stdio
codex app-server  ◄──►  ~/.codex  ◄──►  Codex Desktop App (same Workspace!)
```

完整设计见 [SPEC.md](./SPEC.md)。

---

## 快速开始

### 前置依赖

- macOS（或 Linux），已安装 **Antigravity** 与 **Codex Desktop App / Codex CLI**（`>= 0.177`）
- **Node.js `>= 22.5`**（使用内置 `node:sqlite`，零原生编译依赖）
- **适用范围**：本插件驱动用户本机的 Codex CLI / Codex Desktop，适用于 Antigravity App / CLI / IDE 等本地环境（不适用于无本机 Codex 的纯云端 Remote Agents）。

### 方式一：通过 Antigravity CLI 一键安装（推荐）

仓库已内置自包含的单文件 MCP Bridge（`scripts/bridge.mjs`），无需手动编译即可直接安装：

```bash
agy plugin install https://github.com/saiichi/agy-codex-orchestrator.git
```

### 方式二：从源码安装（开发者）

```bash
git clone https://github.com/saiichi/agy-codex-orchestrator.git
cd agy-codex-orchestrator
npm ci
npm run install:global
```

两种方式均会将插件安装到 `~/.gemini/config/plugins/agy-codex-orchestrator/`（通过 `${PLUGIN_ROOT}` 定位脚本，不修改 `~/.gemini/config/config.json`）。安装后可在 Antigravity 的 **Customizations / Plugins** 页面随时一键启停。

### 运行 Phase 0 实机可见性探针

```bash
npm run probe -- --workspace /path/to/your/workspace
```

该脚本会在目标 Workspace 中通过官方 `codex app-server` 创建一个只读探针线程并释放写锁，打印 `codex://threads/<id>` 链接供你在 Codex Desktop App 中确认分组与可见性。

### 卸载

```bash
agy plugin uninstall agy-codex-orchestrator
# 或从仓库运行：
npm run uninstall:global
```

---

## 手动监控模式（`/codex-monitor`）

仅在用户输入 `/codex-monitor` 或明确要求进入监控模式时启用。普通请求沿用默认的 `architect` 工作流。

例如，输入 `/codex-monitor 修复解析器的空输入问题，补回归测试并运行 npm test`。AGY 将原始需求交给 `[AGY][Monitor]` 线程，由 Codex 负责调研、规划、实现和验证。明确的修复任务直接使用 `default`。大型、开放式或要求先规划的任务使用 `plan`，计划通过后在同一线程切回 `default`。

**同一工作区内，一个 AGY 会话默认绑定一个 Monitor 线程。** 从复盘、采纳方案到实施和代码审查，每次派发前都用 `codex_thread_list({ workspacePath, agyConversationId })` 查找最近更新的 Monitor 线程。注册表和实时查询（`agyOnly: false`）均支持会话筛选。已有回合在运行或等待输入、审批时先等待，结束后用 `codex_task_continue` 续接。传入 `agyConversationId` 后，即使再次调用 `codex_task_start` 并指定 `allowDuplicate: true`，桥接层也会返回活跃线程或自动续接原线程。

中途启用时，AGY 仅复用对话已有信息，不额外查仓库、规划、改文件或运行测试。新建线程时用 `conversationContext` 汇总原始目标、约束、已排除的方案和复现信息，用 `lockedDecisions` 传递已确定的决策。续接时用 `conversationContext` 补充新确认的事实。

Monitor 默认保留订阅和写锁，Codex Desktop App 可只读查看。要在桌面端直接输入，请让 AGY 调用 `codex_thread_release({ threadId })`。桥接进程退出或空闲回收后写锁也会释放，会话绑定仍保存在注册表中。若续接报 `already has an active writer`，AGY 必须停止并请用户决定如何继续。建议在桌面端关闭该线程或重启应用后重试原线程。用户也可以直接在桌面端继续，或明确授权 AGY 使用 `forceNewThread: true` 另开线程。

AGY 通过 `codex_task_wait` 静默等待，普通命令、文件变动和差异更新不会唤醒它。回合结束或出现待处理输入、审批时，AGY 自行处理常规工程选择，过滤过度防御的代码与计划、反复请示、跳过验证或过度模拟测试等行为。桥接层提供 `over_defense_signal`、`defensive_hesitation` 和 `unverified_completion` 告警。自主跟进最多 3 轮。仅写锁冲突、高风险授权、密钥或认证、产品或破坏性决策、指定的计划评审和熔断等情况需要用户介入。详见[监控流程](./skills/codex-monitor/SKILL.md)和[判断示例](./skills/codex-monitor/references/escalation-and-anti-defense.md)。

## MCP 工具列表（`agy-codex-bridge`）

| Tool | 说明 |
| :--- | :--- |
| `codex_workspace_ensure` | 规范化路径并幂等创建/匹配对应 Codex Project |
| `codex_task_start` | 按 `workflowMode` 创建 Exec 线程或创建、复用 Monitor 线程，可选 `collaborationMode`（`plan` 或 `default`），支持异步、同步、幂等回执和 Git Worktree |
| `codex_task_continue` | 复用线程发送指令，可切换协作模式及模型，自动检测用户在 Codex App 的介入 |
| `codex_task_wait` | 事件驱动等待，返回 `wakeReason`、计划、命令结果和待处理请求，默认 180 秒，可设 5–600 秒 |
| `codex_task_respond_input` | 按问题 ID 回复输入请求，或提交 MCP 交互请求的操作和内容 |
| `codex_task_status` | 异步长轮询监控（增量事件、修改文件、待审批项、Watchdog 告警） |
| `codex_task_steer` | 向运行中 Turn 注入实时纠偏（`turn/steer`） |
| `codex_task_interrupt` | 优雅中断偏航或卡死的 Turn（`turn/interrupt`） |
| `codex_task_approve` | 回复命令、文件变更和权限审批请求，高风险操作须先征得用户同意 |
| `codex_review_start` | 启动独立只读 `[AGY][Review]` 线程并运行收敛与证据门槛校验 |
| `codex_review_dismiss` | 架构师记录非 `P0` 问题的驳回理由（写入单调台账防复提） |
| `codex_thread_list` | 查询当前 Workspace 关联的 Codex 线程及直达深链 |
| `codex_thread_release` | 主动释放写锁（`thread/unsubscribe`）并可选唤起 Codex App |

---

## 可选环境变量配置

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `AGY_CODEX_BIN` | 自动探测（优先 Codex App 内置 CLI） | 显式指定 `codex` 二进制路径 |
| `AGY_CODEX_SYNC_DESKTOP_INDEX` | `true` | 同步 Codex Desktop 侧边栏项目分组索引（`.codex-global-state.sqlite`），确保 `[AGY][Exec]` / `[AGY][Review]` 直接归属到对应 Workspace 文件夹 |
| `AGY_CODEX_CLIENT_NAME` | `agy-codex-orchestrator` | `initialize.clientInfo.name` 标识 |
| `AGY_ROLE_GUARD_MODE` | `advisory` | `advisory`（推荐） / `strict`（硬拦截 AGY 改业务源码） / `off` |
| `AGY_CODEX_MAX_FIX_ROUNDS` | `2`（硬上限 `3`） | 最大自动修复轮次，超限熔断 |
| `AGY_CODEX_MAX_DISMISSED_P1` | `2` | 同任务架构师驳回 `P1` 触发熔断阈值 |
| `AGY_CODEX_AUTO_APPROVE_SAFE` | `true` | 是否自动放行工作区内白名单读/测命令 |
| `AGY_CODEX_IDLE_TTL_MS` | `300000` (5 min) | 无活跃 Turn 时自动回收 `codex app-server` 进程 |
| `AGY_CODEX_MONITOR_HOLD_LOCK` | `true` | 仅设为 `false` 时，Monitor 恢复每轮结束自动退订并释放写锁 |
| `AGY_CODEX_MONITOR_IDLE_TTL_MS` | `14400000`（4 小时） | 范围为 60000–86400000 毫秒。仍有 Monitor 保留写锁时，进程空闲回收时间取此值与 `AGY_CODEX_IDLE_TTL_MS` 中的较大值 |
| `AGY_CODEX_DEFAULT_MODEL` | 继承 Codex 默认配置 | 覆盖默认 Codex 模型 |
| `AGY_CODEX_DEFAULT_EFFORT` | 继承 Codex 默认配置 | 覆盖默认 reasoning effort |

---

## 开发与测试

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

## License

[MIT](./LICENSE)
