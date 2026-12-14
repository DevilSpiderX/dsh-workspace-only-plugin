# 适配 dsh 0.3.0-rc.1（T51）

起点：插件主线在 0.2.2-rc.x 上开发（`devDependencies` 曾钉 `0.2.1-rc.5`），
适配时本地 develop 落后远程 15 个提交（T41–T50），因此工作是在
**0.3.7-SNAPSHOT**（T50 之后）上重做的。

目标：`C:\Code\deepseek-harness` 的 **0.3.0-rc.1**（HEAD `bb6cdc3826`）。

## 核对方式

1. 逐条读 `docs/upgrade-guide/v0.2.2-rc.3` → `v0.3.0-alpha.1` 的每一条 `guide.md`，按插件实际用到的接口面筛选；
2. 直接读 0.3.0-rc.1 源码核对签名（`packages/*/*/src`），不信记忆；
3. 把 `devDependencies` 升到 `0.3.0-rc.1`（cordis 4.2.0 / schemastery 3.20.0）后跑 `pnpm typecheck`——**类型只暴露了两处**（`appendPluginRecord` 迁包），其余面插件都用 `ctx.get(...)` 最小形状收窄，必须靠源码核对；
4. 用 `npm pack` 把契约相关包（0.3.0-rc.1）解到 `tmp/compat/profiles/probe/node_modules/@deepseek-ai/`，给 `check-compat.ts` 新增的 `--root` 参数做**探针安装**，让自检对两个版本各跑一次。

## 真断点（不改会坏）

| 面 | 0.3.0-rc.1 的事实 | 改动 |
|---|---|---|
| 插件记录通道 | `appendPluginRecord`/`pluginRecordOf` 随 `Session` 实现从 `@deepseek-ai/dsh-session` 迁到 **`@deepseek-ai/dsh-session-store`**（0.2.3-alpha.3 起 `dsh-session` 只留事件与类型） | `src/host/session-state.ts` 换 import；`package.json` 增 `dsh-session-store` devDep |
| 工具条件注册 | `ctx.tools.register(tool)` 变**单参**、注册期 `when` 条件被移除（`tool-registry-roots`：step-time 工具条件改为「由 provider 按 Agent 提供」）。多传的第二参被**静默忽略** → T48 的「关闭 = 工具对 agent 不可见」会悄悄失效 | `index.ts` 改成 `syncSecondOpinionTool()` **按开关动态注册/撤销**（`settings/document-updated` 的 revision 参数触发同步），`verify-second-opinion.ts` 的源码看守同步改写 |
| 模型目录端点 | `remote.session.modelCatalog()` **已不存在**，搬到 `models` 命名空间的 `catalog()`（`models-remote` 升级条目） | `src/client/index.tsx` 双路读取（models 优先、session 回落旧宿主）；解析器不变 |
| 工作区根语义 | `session.header.cwd` 只是**创建时**的原始项目目录；平台沙箱边界取 `ctx.workingDirectory.get(session)`（`sandbox-policy` 自己就是 `?? header.cwd`） | 新增 `workspaceRootOf()`，pre-execute 与 snapshot 的 `cwd` 都改用它 |
| 运行时门槛 | dsh 0.3 要求 Node `^24.22.3 || >=26.13.1` | `engines` 同步 |

## 契约不合规（不崩，但会失去功能/审计）

| 面 | 事实 | 改动 |
|---|---|---|
| `systemPrompt` 的会话来源 | 0.3.0-rc.1 的 `AssembleContext` 新增 `session`；更早版本只有经 `dsh-agent` 声明合并的 `agent` | `text: (context) => context.session ?? context.agent?.session`，并标 `required: true`（关掉可选运行时上下文时也保留权限叙述） |
| deny 的结构化错误 | `dsh-tools` 的 `ToolErrorInfo` 必填 `name` | 三处 deny 补 `{name: exec.name, code}`；`dsh-augment.d.ts` 同步 |
| 预设改名生效 | 客户端目录缓存需 `permission-presets/catalog-changed` 才失效 | `renamePresetLabel` 改名后广播该事件 |
| pending 交互的会话键 | `SessionPendingInteractionBase.sessionId` 是必需 `SessionId`，投影按它组织 | ask 载荷缺 `sessionId` 时**不落座**（交给 presence 超时走回退链），类型收紧为 `string` |
| 会话行标题 | 0.3.0-rc.1 的 `SessionSummary` 有必填 `displayTitle`（`title` 只是可选原始标题） | 徽章 tooltip 先读 `displayTitle` 再回落 `title` |

## 复核过、无需改动的面

- `tools/pre-execute` 的 `ToolExecution`/`PreToolDecision`/`next()` 形状；`allow`/`deny`/`cancel`/`ask` 词汇。
- `approval/request` waterfall 的四实参形态、`ApprovalOutcome` 四词汇、`ApprovalRequestId` 导出、`approval/asked`+`approval/decided` 审计对（新增的 `displayReason` 是可选项，插件不填）。
- `userQuestions.ask` 的请求/回答形状（返回 label 数组、`NO_PROVIDER`、abort 撤卡链路）；`askTimed` 是新增形态，插件不用。
- 转发事件白名单：`approval/request`、`user-questions/request`、`settings/document-updated` 三项**都还在**，无删除；`settings/document-updated` 的第二参在平台声明里是 `revision: number`，插件继续把它当 ask/askDone/scopeChanged/listsChanged 通道属「跨语义借用」（转发层只做 lossless-JSON 断言、参数原样展开，0.3.0-rc.1 仍未校验载荷类型）。
- Remote/typert：prototype key 字面量、`TypertContribution` 字段、`InvocationDescriptor`（含 `parameters`/`codec`/`source`）、Gateway 的 strict 优先解析、source-mode 形参名提取、`connection.rpc.call("/api", ...)` 与 `remote.$on` —— 全部未变。
- `commands.register`（新增字段全可选）、`llm.stream`、`agentDefaultModel.currentSelection()`、`sandboxPolicy.resolve`、`ctx.sessions.list/get`、`sessionQuery.listSessions`、`settings.update/mutate`、`permissionPresets.presets` —— 未变。
- Client 侧：5 个槽位全部在位（`settings.section`/`conversation.input.left`/`conversation.view`/`conversation.composer`/`conversation.session.header.actions`），`registerPendingInteraction` 的 precedence 与「每 session 单席位」语义不变，`uiWorkspace.openSession`/`sessions.subagentAddress` 不变，槽位组件标准 props 多传无害（插件手写子集），`ui-primitives` 的 `Button`/`Input`/`Menu`/`MenuEntry`/图标导出齐全，`PLATFORM_MODULES` 仍登记 `react`、`react/jsx-runtime` 与 `@deepseek-ai/dsh-client-ui-primitives`（官方 bundle 改用 `<pkg>/client` specifier，包根与 `/client` 在模块表里等价）。
- 会话数据格式 `SESSION_FORMAT_VERSION` 仍是 4，`plugin:` 记录与 `known-event-types` 词汇未变，`learn.sqlite3` 与 `sessions/<id>/whitelist.json` 无需迁移。

## 注意到的位置变化（不是断点）

- 「N 个子智能体」下拉已随 0.2.2-rc.3 的 `session-panel-entries` 迁进会话面板（`conversation.session.panel.section`）；插件的「待审批」徽章仍留在 `conversation.session.header.actions`（标题栏动作区），order 11 的注释已同步更正。
- `settings/document-updated` 的消费方变多了（`ui-settings-subagent`、`ui-model-selection` 等），插件每次广播会让这些面重读设置——功能无碍，属长期负债。
- `Session.snapshotEvents()` 仍可用但已标 `@deprecated`（新面是异步 `readEvents()`）；`session-state.ts` 的同步折叠暂留，中期宜迁到投影或缓存。

## check-compat 的变化

- 探测 3：按安装版本自适应（`dsh-session-store` 优先、`dsh-session` 回落），并单独看守 `ignorable` 信封标记。
- 探测 8/14：改查 `dsh-client-web` 的 `PLATFORM_MODULES` 真源（`moduleTableHas` 同时接受包根与 `<id>/client`），旧「已发布 bundle 是否 request 该 id」判据在 0.3 会假红、在自家压缩产物上会空真。
- 探测 11：只钉「`mode === effectiveMode` + 返回当前档位」语义（0.3 把首行扩成「相等或更窄都不弹窗」）。
- 新增探测 17（工作区根，`dsh-working-directory`）与 18（模型目录端点，`models/catalog` 或 `session/modelCatalog` 至少一个）。
- 新增 `--root <node_modules 目录>`：显式源根优先，用来核对**尚未安装**的 dsh（本次用 `tmp/compat` 探针验证 0.3.0-rc.1 全绿）。

## 验证

```sh
pnpm build                            # tsc --noEmit + host/client 产物
pnpm test                             # 单点测试
node scripts/verify-scanner.ts        # 词法扫描
node scripts/verify-allow-command.ts
node scripts/verify-learn.ts
node scripts/verify-session-cleanup.ts
node scripts/verify-second-opinion.ts # 42 项（含「按开关动态注册/撤销」看守）
node scripts/verify-remote-service.ts
node scripts/check-compat.ts                                            # 本机旧安装
node scripts/check-compat.ts --root tmp\compat\profiles\probe\node_modules  # 0.3.0-rc.1
```

## 真机冒烟：设置页「模型列表加载失败」（T52 修复）

本机升级到 0.3.0-rc.1 后，设置页出现「模型列表加载失败，暂时只能跟随当前模型」。根因**不是**平台契约漂移，而是 cordis 的上下文访问语义：

- `ctx.remote.models` 的 `models` 是客户端命名空间服务（`remote.models`）；**未在插件 `inject` 里声明**时，访问会**抛错**（`cannot get property "models" without inject`，见 `vendor/cordis/src/reflect.ts` 的 proxy get），而不是返回 `undefined`；
- 该异常被设置卡的 `try/catch` 吞掉，界面上只剩兜底文案，控制台也看不到根因；
- 又不能把 `remote.models` 加进 `inject`：旧宿主（0.2.x）没有该服务，客户端插件会因缺依赖**整体不激活**。

修复：改经 `ctx.get("remote.models")`（无 inject 要求、缺失返回 `undefined`），回落 `ctx.get("remote.session")`；`verify-remote-service.ts` 新增第 4 组源码看守（`src/client/index.tsx` 必须含 `ctx.get?.("remote.models")`，且不得出现 `ctx.remote` 直读 `models`）。

教训：**静态契约核对覆盖不到「cordis 服务可见性语义」**——同类写法在 0.2 能跑，只是因为对应命名空间恰好写在 `inject` 里。真机冒烟不可跳过。