# AGY × Codex 协同工作流技术规格说明书（Spec v0.2 — 定稿基线）

> **定位**：开源、可托管于 GitHub 的 Antigravity（AGY）全局插件 **`agy-codex-orchestrator`**。
> 让 **AGY（Gemini）担任架构师、设计者与监控者**，让 **Codex（GPT）担任执行者与独立代码审查者**；所有 Codex 对话原生可见于 **Codex Desktop App 的同一 Workspace / Project**，并内置**防 GPT 过度防御**与**防 Gemini × GPT 分歧不收敛**的确定性工程护栏。

---

## 1. 已确认的核心决策（Locked Decisions）

| ID | 决策项 | 定稿方案 |
| :--- | :--- | :--- |
| **D-1** | **实现语言与运行时** | **TypeScript (Node.js)**，配合 `@modelcontextprotocol/sdk` 与 `codex app-server generate-ts` 生成的强类型协议定义 |
| **D-2** | **AGY 角色护栏模式** | 默认 **`advisory`**（通过 `rules/AGENTS.md` + `skills/` 强引导；提供环境变量一键切换 `strict` / `off`） |
| **D-3** | **Review 线程策略** | 默认在**同一 Workspace** 下新开**独立只读线程 `[AGY][Review]`**（`sandbox="read-only"`，零确认偏见） |
| **D-4** | **Codex 执行审批策略** | 默认 **`workspace-write` + `on-request`**（工作区内常规读/测/构建命令由 AGY 监控按策略放行；破坏性/越界/敏感操作升级人类确认） |
| **D-5** | **安装与托管方式** | 源码托管于 **GitHub** 仓库，通过安装脚本全局部署/软链至 `~/.gemini/config/plugins/agy-codex-orchestrator/`，所有 AGY Workspace 通用 |
| **D-6** | **防过度防御与收敛机制** | 三层约束（提示词契约 + Schema 举证门槛 + Bridge 确定性台账/震荡熔断），拒绝无限口水仗与过度防御样板代码 |

---

## 2. 同类开源项目调研与差异化定位

在设计本方案前，调研了当前（2025–2026）GitHub 上最相关的 7 类开源项目，吸收其优秀工程实践并规避已暴露的生产踩坑：

| 开源项目 | 定位与协议 | 核心借鉴点 | 已暴露痛点 / 与本需求的差距 |
| :--- | :--- | :--- | :--- |
| **`openai/codex-plugin-cc`**（OpenAI 官方 Claude Code 插件） | 三层结构：Markdown 指令 → Node.js Broker → `codex app-server` (JSON-RPC 2.0)；含 `/codex:review`、`/codex:adversarial-review`、`/codex:rescue`、`/codex:transfer` | 1. 证实 `codex app-server` 是驱动持久化线程与 Desktop 可见性的官方正道<br/>2. 异步后台作业 + 状态查询模型<br/>3. 独立对抗审查（adversarial review）思路 | 1. **面向 Claude Code**，非 AGY 原生架构师/监控者分工<br/>2. **已知生产坑**：长期存活 Broker 会导致 `~/.codex/auth.json` 单次刷新 Token 失效及 MCP 子进程内存泄漏<br/>3. **已知生产坑**：`Stop` Hook 自动触发 Review Gate 极易造成无限循环、急速耗尽额度与空转卡死 |
| **`codex-plugin-antigravity` / `Common-ka/codex-antigravity-bridge`** | 社区对 AGY ↔ Codex 的桥接/移植尝试 | 验证了 AGY 环境集成 Codex 的可行性 | 偏单次委派或 CLI 包装；缺少完整的架构师→监控→独立审查状态机、Codex Desktop 同 Workspace Project 对齐、写锁释放与双模型收敛协议 |
| **`codex-app-server-mcp`**（`Goudu666` / `j-pollack` 等） | 将 `codex app-server` 封装为通用 MCP Server，支持异步创建/steer/interrupt 持久线程 | 证明 **MCP Server 包装 `codex app-server` + 异步长轮询** 比拼接 `codex exec` 更可靠且支持实时 `turn/steer` | 仅提供底层通用 RPC 包装；未包含 AGY Plugin 封装、Workspace→Project 自动映射、防过度防御与分歧熔断机制 |
| **`AV-Labs-Co/cos-codex-bridge`** | 面向 Chief-of-Staff 编排者的本地 stdio MCP Server | 引入 **Durable Receipts（带 payload hash 的幂等回执）** 与目录范围隔离，跨重启不丢单、不重复派发 | 面向通用 CoS 调度，缺少 Codex Desktop Workspace 归属对齐与双模型审查收敛闭环 |
| **`Szpadel/codex-mcp-code-review`** | 专注把 `codex app-server` 的 `review/start` 封装为 MCP 代码审查工具 | 轻量接入未提交改动审查 | 仅覆盖 Review 单点，不含执行、实时监控、纠偏和修复收敛 |
| **`Z-M-Huang/claude-codex-gemini`** | 三模型流水线（Gemini 规划 + Claude 执行 + Codex 终审） | 验证了「Gemini 擅长高层架构规划 + Codex 擅长严格终审」的跨模型互补优势 | 依赖三端 CLI 串联，未解决 Codex Desktop App 原生同 Workspace 可见与人工无缝接管，也缺乏防双模型拉扯的确定性熔断 |
| **`BeehiveInnovations/pal-mcp-server`**（原 `zen-mcp-server`） | 多模型 Provider 抽象层与 Consensus 编排 MCP | 多模型协同抽象经验 | 偏无状态 API / 多模型投票讨论，不在 Codex App 中保留可交互的原生工作区对话，且自由辩论模式容易耗 Token 不收敛 |

### 本项目的差异化价值（为什么值得独立开源）

1. **AGY 原生一等公民**：完整封装为 AGY Plugin（`plugin.json` + `mcp_config.json` + `rules/AGENTS.md` + `skills/` + 可选 `hooks.json`），一键开关。
2. **Codex App 同 Workspace 可见 + 人机无缝接力**：基于 `codex app-server` + `project/create` + `thread/start(cwd, projectId)` + `thread/unsubscribe` 主动释放写锁，实现 AGY、Codex、人类三方共享同一工作区对话。
3. **吸收 `codex-plugin-cc` 血泪教训**：
   - **禁止在 `Stop` Hook 中自动发起 Codex Review**（杜绝无限循环与空转卡死）；
   - **Broker 闲置回收 + Turn 结束立即 `thread/unsubscribe`**（杜绝 refresh token 过期、writer-lock 冲突与残留 MCP 进程泄漏）。
4. **首创工程化的「防 GPT 过度防御 + 双模型确定性收敛」护栏**：把跨模型协作从“看运气扯皮”变成可预测、可熔断、有边界的工程流水线。

---

## 3. 角色职责与系统架构

### 3.1 角色职责矩阵

| 维度 | AGY（Gemini） | Codex（GPT — Executor） | Codex（GPT — Reviewer） |
| :--- | :--- | :--- | :--- |
| **定位** | **架构师 · 设计者 · 监控者 · 仲裁者** | **代码执行者** | **独立代码审查者** |
| **输入** | 用户需求 + 仓库只读上下文 | AGY 产出的自包含 Task Packet（含 `Locked Decisions`） | Git Diff + Spec / `Locked Decisions` + 历史问题台账 |
| **职责** | 澄清需求、设计架构、锁定关键决策、拆分原子任务、实时监控与纠偏、按证据门槛裁决 Review 意见、最终验收汇报 | 精准按设计实现、运行验证命令、保持最小克制改动、按裁决后的清单定向修复 | 审查变更中的**真实缺陷**（正确性/安全/Spec 偏离/并发/测试缺口），同时指出过度防御膨胀 |
| **权限** | 默认仅写规划文档、Spec 与配置（`advisory` 模式） | `workspace-write` + `on-request` | 严格 `read-only` + `never` |
| **Codex App 呈现** | — | `[AGY][Exec] <任务名>`（同任务多轮复用） | `[AGY][Review] <任务名>`（同 Workspace 独立线程） |

### 3.2 总体架构图

```mermaid
flowchart TD
    User["用户 (AGY 对话 / Codex App)"] --> AGY["Antigravity Agent (Gemini)<br/>架构师 · 设计者 · 监控者"]

    subgraph Plugin["AGY Global Plugin: agy-codex-orchestrator"]
        Rules["rules/AGENTS.md<br/>分工契约 · 权威边界"]
        Skills["skills/<br/>architect-workflow & review-gate"]
        Hooks["hooks.json (轻量只读)<br/>可选写护栏 & 未收尾提醒"]
        MCP["MCP Server: agy-codex-bridge<br/>(TypeScript / Node.js, Stdio)"]
    end

    AGY --> Rules
    AGY --> Skills
    AGY --> Hooks
    AGY -- "MCP Tool Calls" --> MCP

    subgraph Bridge["agy-codex-bridge 核心模块"]
        WS["Workspace Resolver<br/>realpath / project 幂等对齐"]
        RPC["App-Server Client<br/>JSON-RPC 2.0 + 闲置回收"]
        MON["Monitor & Watchdog<br/>增量事件 / 越界与打转告警"]
        CONV["Convergence Guard<br/>证据门槛 / 单调台账 / 震荡熔断"]
        APP["Approval Router<br/>白名单放行 / 高危升级用户"]
        REG["Durable Registry<br/>幂等回执 + AGY↔Codex 映射"]
    end

    MCP --> WS
    MCP --> RPC
    MCP --> MON
    MCP --> CONV
    MCP --> APP
    MCP --> REG

    RPC -- "JSON-RPC 2.0 over stdio" --> AppServer["codex app-server<br/>(优先匹配 Codex App 内置 CLI)"]
    AppServer --> Store["~/.codex 持久化存储<br/>(threads / projects / rollouts)"]
    Store <--> CodexApp["Codex Desktop App<br/>(同 Workspace 分组可见 · 随时人工接管)"]
    AppServer --> TargetWS["目标 Workspace<br/>(本地目录或隔离 Git Worktree)"]
    CodexApp <--> User
```

### 3.3 端到端闭环时序

```mermaid
sequenceDiagram
    actor U as 用户
    participant A as AGY (Gemini 架构/监控)
    participant B as agy-codex-bridge (MCP)
    participant C as codex app-server (GPT)
    participant App as Codex Desktop App

    U->>A: 提出需求 (Workspace W)
    A->>A: 调研代码库、输出 Spec + Locked Decisions + Task Packet
    A->>B: codex_workspace_ensure(W)
    B->>C: project/list -> project/create (幂等)
    C-->>B: projectId

    A->>B: codex_task_start(W, title, taskPacket, mode=async)
    B->>C: thread/start(cwd=W, projectId, threadSource="user")
    B->>C: thread/name/set("[AGY][Exec] ...")
    B->>C: turn/start(taskPacket + Anti-Over-Defense 指令)
    B-->>A: { threadId, turnId, codexDeepLink, receiptHash }
    Note over App: 同 Workspace 下出现 [AGY][Exec] 对话

    loop 异步长轮询监控 (waitSeconds=30~45)
        A->>B: codex_task_status(threadId, sinceSeq)
        C-->>B: 流式事件 (command/fileChange/diff/approval)
        B-->>A: 增量遥测 + Diff 统计 + Watchdog 告警
        opt 范围越界 / 原地打转 / 过度防御膨胀
            A->>B: codex_task_steer(threadId, expectedTurnId, 纠偏指令)
            B->>C: turn/steer(...)
        end
        opt 触发审批请求
            A->>B: codex_task_approve(threadId, requestId, decision)
            B->>C: 审批响应 (高危/越界先请示用户)
        end
    end

    C-->>B: turn/completed
    B->>C: thread/unsubscribe (立即释放写锁)

    A->>B: codex_review_start(W, target, specContext, lockedDecisions, ledger)
    B->>C: thread/start(独立只读 Review 线程, cwd=W, projectId, sandbox="read-only")
    B->>C: thread/name/set("[AGY][Review] ...")
    B->>C: 结构化 Review Turn (含证据门槛 Schema)
    C-->>B: Raw Review Findings
    B->>B: Convergence Guard 校验 (证据门槛降级 / 台账去重 / 震荡检测)
    B->>C: thread/unsubscribe
    B-->>A: Normalized Verdict + Convergence Status

    alt REQUEST_CHANGES (有实证 P0/P1 且未达熔断上限)
        A->>B: codex_task_continue(execThreadId, 仅修复确认清单)
        Note over A,C: 第 2 轮起进入 Delta-Only 增量复审 (默认上限 2 轮, 硬上限 3 轮)
    else CIRCUIT_BREAK (震荡 / 超轮次 / 架构分歧)
        A->>U: 呈现「双向裁决卡」(Gemini 立场 vs GPT 证据 + 一键选项)
    else APPROVE
        A->>U: 汇报交付结果 + 验证证据 + Codex App 直达链接
    end
```

---

## 4. 防 GPT 过度防御规范（Anti-Over-Defense Protocol）

GPT/Codex 模型在自动编码和审查时常见的两类“过度防御”问题，会同时劣化代码质量并拖垮迭代效率。本规范通过 **三层约束** 强制纠偏：

### 4.1 针对 Codex Executor 的「极简克制编码」约束

写入 `thread/start.developerInstructions` 与 Task Packet 固定段：

1. **禁止边界内冗余防御（Trust Internal Invariants）**：
   - 仅在真正的**外部信任边界**（用户输入、网络响应、文件系统/环境变量读取、反序列化外部数据）做校验与错误处理。
   - **禁止**对内部函数之间已由 TypeScript 类型或调用方契约保证的不变量重复判空、层层 `try/catch` 吞错、或编造无意义的 fallback 默认值。内部不变量被破坏时应 **Fail Fast**（尽早暴露），而非静默降级掩盖 Bug。
2. **严格 YAGNI 与最小 Diff 原则**：
   - 禁止为“将来可能扩展”提前引入未被 Spec 要求的抽象层、工厂类、feature flag、兼容层或可配置开关。
   - 禁止顺手重构 `scope_out` 或与当前任务无关的历史代码、格式、注释。
3. **直接执行、禁止过度保守推诿**：
   - 在已授权的 `workspace-write` 沙盒和 `scope_in` 范围内，直接落盘实现并运行真实测试命令，禁止因为臆测风险而擅自退化为“只给伪代码/只写 mock/绕过验证”。

### 4.2 针对 Codex Reviewer 的「反吹毛求疵与反 P0/P1 通胀」约束

写入 Review 线程的 `developerInstructions` 与 JSON Schema：

1. **硬性严重度定义（禁止通胀）**：
   - **`P0`（阻断级）**：确定会触发崩溃、数据损坏/丢失、安全漏洞、或直接违反 Spec 核心契约的缺陷。
   - **`P1`（必修复）**：具体输入/状态路径下会发生的逻辑 Bug、竞态条件、资源泄漏、或缺失覆盖关键路径的测试。
   - **`P2`（建议级，不阻断合入）**：可读性改进、局部性能微调、次要边界增强、轻微代码重复。
   - **`NIT`（纯风格，不阻断合入）**：命名偏好、注释措辞、格式习惯。
2. **强制举证门槛（Evidence Bar）**：
   - 每一条 `P0` 或 `P1` **必须**给出：精确 `file:line`、`evidence_type`（`failing_test` | `concrete_bug_trace` | `security_exploit` | `spec_violation`）以及**可复现的具体触发路径或输入**。
   - 明确**禁止**将以下内容标为 `P0`/`P1`：
     - 缺乏具体触发条件的假想式担忧（"what if in the future someone passes..."）；
     - 要求在内部可信调用链中增加冗余 `try/catch` / 多余防御判空；
     - 质疑 Spec 中已明确写入 `Locked Decisions` 的设计取舍（除非能举出确定性的 `P0` 正确性/安全反例）；
     - 指摘本次未修改的存量历史代码。
3. **反向检查过度防御（Anti-Bloat Check）**：
   - Reviewer 的职责包含识别 Executor 引入的**过度防御样板、无用 fallback、静默吞错、以及越界重构**，标记为 `category: "over_defense"` 提醒收敛精简。

### 4.3 Bridge 层的确定性自动降级规则（代码强制，不靠模型自觉）

`convergence-guard.ts` 在把 Review 结果交回 AGY 前自动执行校验：
- 若某条 `P0`/`P1` 缺少有效 `file` / `line` / 非空 `repro_or_trace`，或命中预设的空泛防御话术模式且无实证 → **自动降级为 `P2`（附加标签 `auto_demoted_no_evidence`）**，并在日志中透明记录原始级别。
- 若某条 `P1` 指向的文件不在本次 `git diff` 变更文件集合内（且非直接调用链受影响点）→ **自动标记 `out_of_diff` 并降级为 `P2`**。

---

## 5. 防 Gemini × GPT 分歧不收敛协议（Convergence & Arbitration Protocol）

当架构师（AGY / Gemini）与审查者（Codex / GPT）意见不一致时，严禁通过“自由多轮辩论”碰运气收敛。系统通过 **4 道确定性机制** 保证**严格有限步终止**：

### 5.1 权威边界矩阵（Authority Matrix）

| 争议类型 | 最终裁决权 | 裁决方式 |
| :--- | :--- | :--- |
| **架构选型 / 模块边界 / 范围取舍**（Spec `Locked Decisions` 内） | **AGY（Gemini）** | AGY 有权裁决 `DISMISSED_BY_ARCHITECT` 并记录理由；Reviewer 仅在能提供**可复现 `P0` 缺陷或安全反例**时可挑战 |
| **代码是否存在客观 Bug / 边界崩溃** | **可执行事实（测试 / 编译器 / 复现脚本）** | 不允许口头争论超过 1 轮；AGY 令 Executor 补写最小复现测试或探针，以运行结果一锤定音 |
| **变更内真实逻辑缺陷 / 遗漏场景** | **Codex Reviewer（GPT）** | 满足举证门槛的 `P0`/`P1` 必须修复或升级人类，AGY 不得无故忽略 `P0` |
| **风格 / 偏好 / 抽象粒度之争** | **默认维持现实现（不阻断）** | 强制归类为 `P2`/`NIT`，不触发修复轮次 |

### 5.2 单调问题台账与增量复审（Monotonic Ledger & Delta-Only Re-Review）

防止“修完 A 又在旧代码里翻出 B、C、D”的移动球门（Moving Goalposts）现象：

1. **稳定指纹（Issue Fingerprint）**：`convergence-guard.ts` 为每条 Finding 生成稳定指纹 `hash(file + normalized_symbol + category + core_claim)` 并写入持久化台账（Ledger）。
2. **Round 1（基线全量审查）**：建立初始必修复集合 $S_1 = \{\text{确认的 } P0/P1\}$。
3. **Round 2+（严格增量复审 Delta-Only）**：
   - 将上一轮台账（含 `FIXED_CLAIMED` 与 `DISMISSED_BY_ARCHITECT` 条目及理由）注入本轮 Review 上下文。
   - **明确约束**：本轮仅允许做两件事：
     1. 验证 $S_{k-1}$ 中的未关闭项是否已修复；
     2. 报告**由本次修复 Diff 新引入的回归缺陷**（`introduced_by_fix: true`）。
   - **程序级拦截**：若 Reviewer 重新提出已被 `DISMISSED_BY_ARCHITECT` 的指纹，或对未改动的 Round 1 旧代码新造 `P1`，Bridge 直接拦截并标记为 `DISPUTE_REPEAT`，不计入新一轮修复循环，而是触发熔断评估。

### 5.3 硬性轮次上限与震荡熔断器（Hard Caps & Circuit Breaker）

由 `convergence-guard.ts` 在代码层硬性执行（模型无法绕过）：

| 保护项 | 默认阈值 | 触发动作 |
| :--- | :--- | :--- |
| **最大修复轮次 (`max_fix_rounds`)** | `2` 轮（用户可配，硬上限 `3`） | 达到上限仍有未决 `P0`/`P1` → **立即熔断**，停止循环 |
| **单问题争议上限 (`max_dispute_rounds`)** | `1` 轮 | 同一问题指纹跨轮次反复出现或被驳回后重提 → **立即熔断** |
| **Diff 震荡检测 (`oscillation_detect`)** | 连续两轮修改同一代码块且出现回滚/往复 | 判定为双模型拉扯 → **立即熔断** |
| **架构师驳回阈值 (`max_dismissed_p1`)** | 同任务中 AGY 驳回 ≥ `2` 条实证 `P1` | 说明双模型对设计前提存在结构性分歧 → **立即熔断** |
| **单任务超时 / 预算护栏** | 可配最大耗时与轮次 | 超限暂停并释放写锁，保留完整现场交用户决定 |

### 5.4 熔断后的「双向裁决卡」（Human Tie-Break Card）

一旦触发熔断，AGY 立即停止调用 Codex，向用户输出简洁的 **双向裁决卡**（不甩锅、不隐瞒任何一方证据）：

```markdown
### ⚖️ 协同分歧熔断 — 请拍板（Task: <task-title>）
- **触发原因**：<如：达到最大修复轮次 2 / 同一问题 F-02 连续两轮争议>
- **争议焦点**：`src/foo.ts:88` — <一句话说清分歧点>
- **AGY（架构师）观点**：<理由 + 对应 Locked Decision>
- **Codex（审查者）观点**：<反对理由 + 举证路径/影响评估>
- **当前代码状态**：测试 `<pass/fail>`，Codex 对话直达 `codex://threads/<id>`
- **建议选项**：
  1. **采用 AGY 方案（推荐）**：保留当前实现，记录 F-02 为已知权衡并收尾
  2. **采用 Codex 方案**：按审查意见改动并执行最后一次定向验证
  3. **自定义指示**：由你补充裁决，或在 Codex App 中直接接管修改
```

---

## 6. Workspace 对齐、Codex App 可见性与进程生命周期

### 6.1 为什么用 `codex app-server` 而非 `codex exec`

经本机实测（`codex-cli 0.177.4`、Codex App 内置 `0.180.0-alpha.5`、`~/.codex/state_5.sqlite`）：
- `codex exec` 写入 `source="exec"`、`originator="codex_exec"`、`project_id=NULL`，不落入默认交互式线程列表，且不支持 `turn/steer`、`thread/name/set`、`project/create` 与流式审批。
- `codex app-server`（JSON-RPC 2.0 over stdio，开启 `capabilities.experimentalApi = true`）提供 `project/list`、`project/create`、`thread/start(cwd, projectId, threadSource="user")`、`thread/name/set`、`turn/start`、`turn/steer`、`turn/interrupt`、`review/start` 与 `thread/unsubscribe` 全套官方能力。

### 6.2 Binary 探测与版本一致性

按以下优先级探测 `codex` 可执行文件，确保与本机 Codex App 使用一致的 SQLite Schema 与协议版本：
1. 环境变量 `AGY_CODEX_BIN`（用户显式指定）
2. macOS Codex Desktop App 内置 CLI：`/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`（或 `/Applications/Codex.app/...` 兼容路径）
3. `PATH` 中的 `codex`（如 `/opt/homebrew/bin/codex`）

### 6.3 Workspace → Project 对齐与三层可见性保障

1. **路径归一化**：`fs.realpathSync(workspacePath)` 去除软链接与尾部斜杠。
2. **Project 幂等绑定**：
   - `project/list` 查找 `roots[].path` 包含归一化路径的 Project；
   - 不存在时调用 `project/create(idempotencyKey="agy-ws:" + sha256(path).slice(0, 16), name=basename(path), roots=[{path}])`。
3. **可见性分层策略**（针对本机 Codex Desktop 当前 `projectsMigrated=true` / `threadAssignmentsMigrated=false` 过渡期）：
   - **L1（官方协议，始终执行）**：`project/create` + `thread/start(cwd, projectId, threadSource="user", ephemeral=false)` + `thread/name/set` + `thread/unsubscribe`。
   - **L2（唤起与定位，按需触发）**：始终返回 `codex://threads/<threadId>` 深链；提供可选 `openInApp: true`，通过官方 `codex app <workspacePath>` 或 `open "codex://threads/<threadId>"` 唤起定位。
   - **L3（过渡期兼容开关，默认 `false`）**：仅当 **Phase 0 实机探针**证实 L1+L2 无法让当前版本 Codex Desktop 在侧边栏正确分组时，才在明确评估锁与备份策略后提供显式 opt-in 兼容层；否则坚决不触碰 Desktop 私有库。

### 6.4 进程回收与写锁释放（吸收 `codex-plugin-cc` 教训）

1. **Turn 结束即释放写锁**：每次 `turn/completed`、`turn/interrupted` 或进入等待人类审批/熔断状态后，Bridge 主动调用 `thread/unsubscribe` 释放 `thread-writer-locks`，保证用户在 Codex App 中点击即聊、零锁冲突。
2. **人机接力上下文同步**：每次 `codex_task_continue` 发起前，先 `thread/read` 检查最后一条消息时间/ID 是否晚于 Bridge 记录；若检测到人类在 Codex App 中追加了消息，返回 `humanIntervened: true` 及新增摘要，由 AGY 先吸收人类指示再行动。
3. **App-Server 闲置自动回收（防 Token 过期 & 内存泄漏）**：
   - 仅在有活跃调用时懒启动 `codex app-server --stdio`；
   - 当无任何活跃 Turn 持续超过 `AGY_CODEX_IDLE_TTL_MS`（默认 `5 分钟`）时，优雅关闭 `app-server` 子进程（下次调用自动重启，所有线程状态均已持久化在 `~/.codex`），彻底规避长驻进程导致的 refresh token 失效与子 MCP 服务器堆积。

---

## 7. MCP Tool 接口与 Plugin 规范

### 7.1 `agy-codex-bridge` MCP Tools（10 个正交工具）

| Tool | 用途 | 关键入参 | 关键输出 |
| :--- | :--- | :--- | :--- |
| `codex_workspace_ensure` | 规范化路径并幂等绑定 Codex Project | `workspacePath`, `projectName?`, `openInApp?` | `workspacePath`, `codexProjectId`, `created`, `codexBin`, `codexVersion` |
| `codex_task_start` | 创建 `[AGY][Exec]` 线程并启动任务（支持幂等回执） | `workspacePath`, `title`, `taskPacket`, `lockedDecisions[]`, `scopeIn[]`, `scopeOut[]`, `mode` (`"async"` \| `"sync"`), `model?`, `effort?`, `useWorktree?`, `agyConversationId?` | `threadId`, `turnId`, `projectId`, `status`, `receiptHash`, `codexDeepLink`, `worktreePath?` |
| `codex_task_continue` | 复用 Exec 线程发送修复/追问（先检测人类接管） | `threadId`, `instruction`, `mode`, `effort?` | `threadId`, `turnId`, `status`, `humanIntervened`, `humanMessages?`, `summary?` |
| `codex_task_status` | 监控长轮询：增量事件、Diff、待审批项与 Watchdog 告警 | `threadId`, `sinceSeq?`, `waitSeconds?` (`30`~`60`), `includeDiff?` | `status`, `activeTurnId`, `nextSeq`, `events[]`, `pendingApprovals[]`, `watchdogAlerts[]`, `diffStat`, `lastMessage?`, `tokenUsage?` |
| `codex_task_steer` | 实时纠偏（`turn/steer`） | `threadId`, `expectedTurnId`, `message` | `accepted`, `turnId` |
| `codex_task_interrupt` | 优雅中断（`turn/interrupt`） | `threadId`, `turnId?`, `reason` | `interrupted`, `finalStatus` |
| `codex_task_approve` | 回复执行期审批请求 | `threadId`, `requestId`, `decision` (`"accept"` \| `"decline"`), `reason?` | `resolved` |
| `codex_review_start` | 启动独立只读 `[AGY][Review]` 线程并执行收敛校验 | `workspacePath`, `title`, `target` (`"uncommitted"` \| `"baseBranch"` \| `"commit"` \| `"custom"`), `baseBranch?`, `commitSha?`, `specContext`, `lockedDecisions[]`, `executorThreadId?`, `round?`, `model?`, `effort?`, `mode` | `reviewThreadId`, `codexDeepLink`, `verdict`, `findings[]`（已过证据门槛与去重）, `demotedFindings[]`, `convergence` (`continue` \| `approved` \| `circuit_break`), `circuitBreakReason?` |
| `codex_review_dismiss` | AGY 架构师按权威边界驳回特定 `P1`（写入台账防复提） | `executorThreadId`, `findingFingerprint`, `rationale`, `lockedDecisionRef?` | `recorded`, `dismissedCount`, `circuitBreakTriggered` |
| `codex_thread_list` / `codex_thread_release` | 查询当前 Workspace 关联线程 / 显式释放写锁并可选打开 Codex App | `workspacePath` / `threadId`, `openInApp?` | `threads[]` / `{ released, codexDeepLink }` |

*(注：`codex_thread_list` 与 `codex_thread_release` 作为两个独立工具暴露，共 11 个 MCP 工具。)*

### 7.2 审批分级策略（`workspace-write` + `on-request`）

- **AGY 自动放行（低风险白名单）**：工作区内的只读探索、项目既有 `npm test` / `vitest` / `pytest` / `tsc` / `eslint` / `cargo test` / `go test` 等测试与构建检查命令。
- **强制升级人类确认（高危拦截）**：
  - 删除大量文件或破坏性 shell（`rm -rf`、`git reset --hard`、`git clean -fdx`、`git push --force`）；
  - 越出当前 workspace 根目录的文件读写；
  - 修改敏感配置文件（`~/.ssh`、`~/.codex/auth.json`、系统目录、CI secrets）；
  - 非 Spec 要求的新增外部依赖安装或不可信网络下载执行（`curl | sh` 等）。

### 7.3 `hooks.json` 轻量化原则（防卡死设计）

- **绝不**在 `Stop` Hook 中发起网络请求或启动 Codex Review。
- `Stop` Hook 仅读取本地 `${PLUGIN_DATA}/registry.json`（纯本地文件读，< 50ms，始终检查 `continuationActive == false`）：
  - 若无 `running` 态任务 → 立即输出 `{}` 放行；
  - 若存在 `running` 态任务 → 温和提醒 AGY 确认监控状态或向用户输出当前 `codex://threads/<id>` 链接。
- `PreToolUse` 写护栏默认处于 `advisory`（直接返回 `{}` 零开销）；仅当用户显式设置 `AGY_ROLE_GUARD_MODE=strict` 时拦截 AGY 对业务源码的直接写操作（放行 `*.md`、`SPEC*`、`artifactDirectoryPath`、`.agents/`）。

---

## 8. GitHub 仓库结构与全局安装设计

本仓库设计为**干净、无本机私有信息、可直接开源发布到 GitHub** 的 TypeScript 项目：

```text
agy-codex-orchestrator/                 # GitHub Repo Root (本地: /Users/.../Workspaces/agy-workflow)
├── README.md                           # 中英双语说明、架构图、快速安装与使用指南
├── SPEC.md                             # 本技术规格文档
├── LICENSE                             # MIT License
├── CONTRIBUTING.md                     # 贡献指南与开发规范
├── .gitignore                          # 忽略 dist/、node_modules/、本地运行时状态
├── .github/
│   └── workflows/
│       └── ci.yml                      # GitHub Actions: typecheck + lint + unit tests
├── package.json                        # Root scripts: build / test / lint / install:global / uninstall:global
├── tsconfig.json
├── plugin/                             # AGY Plugin 交付目录 (全局安装/软链目标)
│   ├── plugin.json
│   ├── mcp_config.template.json        # 模板：安装脚本生成解析绝对路径的 mcp_config.json（不入 git 硬编码本机路径）
│   ├── hooks.json
│   ├── rules/
│   │   └── AGENTS.md                   # 角色契约 + 反过度防御 + 收敛裁决规则
│   └── skills/
│       ├── codex-architect-workflow/
│       │   ├── SKILL.md
│       │   └── references/
│       │       ├── task-packet-template.md
│       │       ├── anti-over-defense-checklist.md
│       │       └── review-rubric.md
│       └── codex-review-gate/
│           └── SKILL.md
├── src/                                # agy-codex-bridge TypeScript 源码
│   ├── index.ts                        # MCP Server stdio 入口
│   ├── config.ts                       # Codex binary 探测、环境变量、默认值
│   ├── codex/
│   │   ├── app-server-client.ts        # JSON-RPC 2.0 客户端 + 闲置回收 + 断线恢复
│   │   ├── protocol.ts                 # 协议类型（基于 codex app-server generate-ts）
│   │   └── workspace-sync.ts           # Workspace -> Project 幂等映射与可见性保障
│   ├── workflow/
│   │   ├── monitor.ts                  # 事件流缓冲、Diff 统计、Watchdog 检测
│   │   ├── convergence-guard.ts        # 证据门槛、自动降级、单调台账、震荡熔断
│   │   ├── approval-router.ts          # 审批分类（自动放行 / 升级人工）
│   │   └── prompts.ts                  # 反过度防御与结构化 Review 指令模板
│   └── storage/
│       └── registry.ts                 # Durable Receipts + AGY↔Codex 会话映射
├── scripts/
│   ├── probe-codex-visibility.ts       # Phase 0 实机探针脚本
│   ├── install.sh                      # 全局安装至 ~/.gemini/config/plugins/agy-codex-orchestrator
│   └── uninstall.sh                    # 干净卸载脚本
└── tests/                              # Vitest 单元测试 + Mock App-Server 集成测试
```

### 全局安装流程（零硬编码）

1. `npm ci && npm run build` 编译 `dist/index.js`。
2. `./scripts/install.sh`：
   - 将仓库 `plugin/` 目录（或符号链接）安装到 `~/.gemini/config/plugins/agy-codex-orchestrator/`；
   - 自动根据当前仓库/安装路径生成 `mcp_config.json`（指向已编译的 `dist/index.js`），避免仓库中硬编码任何个人路径；
   - 绝不修改 `~/.gemini/config/config.json`（遵循 AGY 插件规范，用户在 AGY 插件管理页一键启停）。

---

## 9. 分阶段实施与验证路线图

### Phase 0：Codex App 可见性实机探针（Spike — 立即执行）

编写并运行 `scripts/probe-codex-visibility.mjs`（零副作用测试，针对任意本地 workspace 根目录）：
1. 通过 Codex App 内置 CLI (`0.180.0-alpha.5`) 启动 `codex app-server --stdio`（`experimentalApi: true`）。
2. 执行 `project/list` → `project/create` → `thread/start(cwd, projectId, threadSource="user")` → `thread/name/set("[AGY][Probe] Workspace visibility test")` → 轻量只读 `turn/start` → `thread/unsubscribe`。
3. 实机肉眼验收 4 项关键事实：
   - [ ] Codex App 侧边栏是否显示该对话（是否即时出现，或需要切视图/唤起 `codex://threads/<id>`）？
   - [ ] 对话是否准确归属在 `agy-workflow` 对应的 Workspace Project 分组下？（同时验证 `clientInfo.name` 设为 `"agy-orchestrator"` vs `"Codex Desktop"` 是否有过滤差异）
   - [ ] 人类在 Codex App 点开该对话直接追问，是否顺畅无写锁报错？探针再次 `thread/read` 是否能读到人类追加的内容？
   - [ ] 独立只读 Review 线程（`sandbox="read-only"`）是否同样可见并归属同一 Workspace？

### Phase 1：工程骨架 + `agy-codex-bridge` 核心实现

- 初始化 Git 仓库、TypeScript 工程、Vitest、ESLint、GitHub Actions CI、MIT License。
- 实现 `app-server-client`（含闲置回收）、`workspace-sync`、`monitor`、`approval-router`、`convergence-guard`、`registry` 及全部 11 个 MCP Tools。
- 编写完整的单元测试与 Mock App-Server 闭环集成测试（重点覆盖：过度防御 P1 自动降级、Delta-Only 复审拦截旧题重提、Diff 震荡熔断、最大轮次熔断、人类中途接管检测）。

### Phase 2：AGY Plugin 封装与全局安装

- 编写 `plugin/plugin.json`、`plugin/rules/AGENTS.md`、`plugin/skills/*`、`plugin/hooks.json`、`scripts/install.sh`。
- 全局安装至 `~/.gemini/config/plugins/agy-codex-orchestrator/`，验证 AGY 插件列表发现与 MCP 工具加载。

### Phase 3：端到端实战验收 & 推送 GitHub

- 完整跑通一次真实需求闭环（AGY 设计 → Codex App 同 Workspace 可见执行 → 监控与纠偏 → 独立只读 Review → 修复收敛 / 熔断仲裁 → 人类在 Codex App 接管）。
- 整理 `README.md`，通过 `gh` 创建 GitHub 仓库并推送（创建/推送前会先向你确认仓库名与 Public/Private 可见性）。
