# 适配 dsh 0.4.0-rc.2（T55）

起点：插件主线 `0.5.3-SNAPSHOT`，`devDependencies` 上次对齐 **0.3.0-rc.1**
（cordis 4.2.0 / schemastery 3.20.0，T51）。

目标：`C:\Code\deepseek-harness` 的 **dsh-v0.4.0-rc.2**
（HEAD `29eacede0b`，`git describe --tags` = `dsh-v0.4.0-rc.2`）。
本机没有安装该 rc，**本次不做本机安装或真机冒烟**；结论来自目标源码逐项核对、
从 npm 取回的 0.4.0-rc.2 发布包探针，以及本地单测/验证脚本。

## 核对方式

1. 逐个版本读 `docs/upgrade-guide/v0.3.0-rc.2` → `v0.4.0-rc.2` 的相关
   `guide.zh.md`，按插件真正用到的面筛选（覆盖清单见文末）。
2. 用 `git show HEAD:<path>` / `git diff dsh-v0.3.0-rc.1..HEAD -- <path>` 直接读
   0.4.0-rc.2 的契约源码，不信旧笔记或旧类型。
3. 升级 `devDependencies` 跑 `pnpm typecheck`（全绿），再用 `npm pack` 把
   check-compat 需要的宿主包取到 `tmp/compat/profiles/probe-0402/`
   （23 个包，**tmp 不入库**），`node scripts/check-compat.ts --root ...` 对照；
   0.3.0-rc.1 探针与本机旧的 0.3.0-rc.4 各跑一次作回归。
4. `peerDependencies` 用目标源码 `packages/boot/app-boot/src/plugin-compatibility.ts`
   的 `evaluatePluginCompatibility` 实际判一遍支持矩阵。

## 真断点：PTC 父级升权继承让「官方必弹窗」判定失真

### 平台事实（0.4.0-rc.2）

- `packages/sandbox/sandbox-policy/src/index.ts`：`SandboxPolicyRequest` 新增
  `parent?: symbol`；`SandboxPolicyService.resolve` 按
  `mode ?? parentMode ?? session override ?? default` 求值。
  `registerExecutionMode(token, mode)` 把已批准的执行级升级登记在
  `executionModeOverrides`。
- `packages/core/tools/src/contracts.ts`：`ToolExecutionInput.parent?: ToolCallParent`，
  `ToolCallParent.token` 是外层执行令牌；`tools/pre-execute` 收到的 `exec`
  就是 `ToolExecution`（`packages/core/tools/src/events.ts`）。
- 消费侧都按有效模式传 `parent`：`tool-bash/src/index.ts`、
  `tool-pwsh/src/index.ts`、`tool-fs/src/sandbox.ts`、`tool-registry-ptc/src/ptc.ts`
  （`resolveSandboxPolicy(..., includeParent)`；PTC 外层获批后
  `registerExecutionMode(exec.token, escalatedMode)`）。
- `packages/sandbox/sandbox/src/escalation.ts` 的 `approveEscalation` 首行仍是
  `if (mode === effectiveMode || (WIDER_MODES[mode] ?? []).includes(effectiveMode)) return effectiveMode`。
  即：**内层请求等于或更窄于父级继承后的有效模式时零弹窗**；只有严格更宽才问。

### 旧实现的危险点

旧 `standingModeOf(ctx, session)` 只调 `sandboxPolicy.resolve({session})` 拿会话
standing mode。场景：会话 standing = `read-only`，PTC 外层已获批
`workspace-write`；内层工具调用带
`sandbox_permissions: "workspace-write"` + 非空 `justification`。此时：

- 平台按 `exec.parent.token` 得有效模式 `workspace-write`，请求与之相等 →
  **不弹官方审批**（直接允许）；
- 插件的 `isGuaranteedEscalationPrompt` 只看到 standing `read-only`，认为
  `workspace-write` 严格更宽、官方「必然弹窗」→ `return next()` 跳过本插件门禁。

结果：官方没问、插件也没问，越界访问被静默放行。父级已是
`danger-full-access` 而内层传更窄的 `workspace-write` 时同样会漏（内层实际继承的
有效模式是 `danger-full-access`，`approveEscalation` 也走 no-op）。

### 修法

新增 `src/host/escalation-gate.ts`（独立纯函数模块，4 空格缩进、可擦除 TS）：

- `effectiveSandboxModeOf(policy, session, parentToken?)`：把真正的 symbol
  `parentToken` 放进 `sandboxPolicy.resolve({session, parent})`，得到与平台相同的
  有效模式；只有已知档位（`read-only`/`workspace-write`/`danger-full-access`）
  才返回，服务缺席/抛错/未知档位一律 `undefined`。
- `isGuaranteedEscalationPrompt(policy, session, args, parentToken?)`：只读
  `sandbox_permissions` 与 `justification`；目标在 `ESCALATION_TARGETS` 内、理由
  非空，且目标**严格宽于有效模式**才返回 true（官方才会进入审批）。
- `src/host/index.ts` 的 `tools/pre-execute` 调用点传入
  `exec.parent?.token`；`src/host/dsh-augment.d.ts` 的 `PreExecuteCall` 增补
  可选的 `parent?: {readonly token?: unknown}`。
- 0.3 的 `exec` 没有 `parent`、`resolve` 也不认 `parent`：`undefined` 不会进
  请求对象，与旧版行为完全一致（`WIDER_MODES`/`ESCALATION_TARGETS` 值域
  两版相同）。

### 看守

- `tests/escalation-gate.test.ts`（14 个单测）：父级继承的回归矩阵、
  fail-closed、非 symbol 令牌不转交、session 可缺席等。
- `scripts/verify-escalation-gate.ts`（19 项）：命令级矩阵 + **源码看守**钉住
  调用点真的传 `exec.parent?.token`、`PreExecuteCall` 真的声明 `parent`、旧
  `standingModeOf` 已移除（纯函数修对但调用点漏传仍是同一个漏）。
- `scripts/check-compat.ts` 新增探测 **11b**：宿主出现
  `registerExecutionMode` 时（0.4+）核对
  `registerExecutionMode`/`executionModeOverrides`/`parentMode`/`request.parent`
  都在 `dsh-sandbox-policy` 的 `lib/`；老宿主没有这组能力时打印 note 并跳过，
  不误报红。

## peerDependencies 与版本范围（用户要求）

`package.json` 新增：

| peer | 范围 | 说明 |
|---|---|---|
| `@deepseek-ai/dsh-client-ui-primitives` | `>=0.3.0-rc.1 <0.5.0-0` | 客户端直接 require 的 external |
| `@deepseek-ai/dsh-scope` | 同上 | `scopeTarget`/`Scoped`（审批审计用） |
| `@deepseek-ai/dsh-session` | 同上 | `Session` 等类型与运行时 |
| `@deepseek-ai/dsh-session-store` | 同上 | 运行时 `appendPluginRecord`/`pluginRecordOf`（0.3 前不在该包） |
| `@deepseek-ai/dsh-user-approval` | 同上 | `ApprovalRequestId` 等 |
| `@deepseek-ai/cordis` | `>=4.2.0 <5.0.0` | Cordis 4.3.0 对齐；不参与 DSH 版本判定 |
| `@deepseek-ai/schemastery` | `>=3.20.0 <4.0.0` | Config schema；不参与 DSH 版本判定 |

依据：`packages/boot/app-boot/src/plugin-compatibility.ts` 的
`unmetRequirements`——没有 `engines.dsh` 时，只把名称等于
`@deepseek-ai/dsh` 或以 `@deepseek-ai/dsh-` 开头的 peer 与运行版本做
`semver.satisfies(version, range, {includePrerelease: true})`；`cordis`、
`schemastery` 被忽略。所有 dsh-* range 都必须包含运行版本（取交集）。
因此本次**不新增 `engines.dsh`**：它若存在会单独决定兼容性并忽略全部 peer。

用 0.4.0-rc.2 源码实现实际判定（`evaluatePluginCompatibility(manifest, {}, version)`）：

| 运行版本 | 结果 |
|---|---|
| `0.2.2-rc.5` | 拒绝（5 个 dsh-* peer 不满足；本插件自 T51 起实际依赖 0.3 才并入的 `dsh-session-store`） |
| `0.3.0-rc.1` / `0.3.0-rc.4` | 通过 |
| `0.4.0-rc.1` / `0.4.0-rc.2` / `0.4.9` | 通过 |
| `0.5.0-0` / `0.5.0-rc.1` | 拒绝 |

README/AGENTS 中旧的「不声明 peerDependencies」「0.2.2-rc.x 仍兼容」表述已同步更正为新范围。

## 依赖与安装副产物

- `devDependencies`：`@deepseek-ai/*` 从 `0.3.0-rc.1` 升到 `0.4.0-rc.2`，
  cordis 4.2.0 → **4.3.0**，schemastery 3.20.0 → **3.21.0**；`pnpm-lock.yaml` 同步。
- pnpm 12 的供应链发布时效策略在 `pnpm install` 时自动把 16 个新 rc 包写入
  `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude`（`@deepseek-ai/dsh-agent`、
  `dsh-session-store` 等本次依赖闭包里的新包）。这是让干净环境可以安装这套
  devDependencies 的必要副产物（否则会被 minimumReleaseAge 策略拦住/询问），
  随本次依赖升级入库；不是运行时依赖变更。
- 产物 `lib/` 由 `pnpm build` 重新生成；`dependencies` 仍只有原先 4 个第三方库，
  未新增运行时依赖。

## Cordis 4.3：关联服务键迁移暂缓（有意的取舍）

`v0.4.0-alpha.1/cordis-associate-colon`：`remote.<namespace>` 服务键改为
`remote:<namespace>`；但**当前 0.4.0-rc.2 仍在 `ctx.inject`/`ctx.get`/`ctx.set`/
`ctx.provide` 等位置静默接受旧 `.` 键**并规范化：

```ts
// vendor/cordis/src/utils.ts（0.4.0-rc.2）
export function normalizeServiceName(name: string): string {
  return name.includes('.') ? name.replaceAll('.', ':') : name
}
```

插件客户端的 `inject` 仍是
`["connection","slots","locale","remote","remote.settings","remote.session","uiSession","sessions","uiWorkspace"]`，
`ctx.get` 仍用 `ctx.get?.("remote.models")` / `ctx.get?.("remote.session")`。
不改的原因：0.3.x 随附的 Cordis 4.2 只认旧 `.` 键；如果直接改 `:`，客户端插件在
0.3.x 会因缺服务整体不激活。0.4.0-rc.2 下旧键经上面的规范化照常工作（无告警）。
**这是过渡兼容**：后续取消 0.3.x 支持时，应一次性把 `inject` 与 `ctx.get` 的
`remote.settings` / `remote.session` / `remote.models` 迁到 `:`；本次保留并在
README/AGENTS 中写明。

其余 Cordis 指南：`cordis-event-options` 不需要改（插件所有 `ctx.on` 都没有第三参
布尔值）；`cordis-std-timer` 不适用（插件用原生 `setInterval`/`setTimeout` +
`unref`，不注入 `timer`、不读 `ctx.timer`）。

## 复核后无需改动的契约（0.4.0-rc.2 源码）

| 面 | 事实 | 结论 |
|---|---|---|
| `tools/pre-execute` / `ctx.tools.register` | `events.ts` 仍是 `exec: ToolExecution`、`next(): Promise<PreToolDecision>`；`PreToolDecision` 仍有 `allow` / `deny{reason,info?}` / `cancel` / `ask`；`register(tool: ToolDefinition)` 仍是单参 | 不改；`info.name`+`code` 仍合法 |
| `ToolErrorInfo` / deny 词汇 | `dsh-tools` 词汇仍在 | 不改 |
| 审批 | `ApprovalOutcome` 仍是 `allowed-once`/`rejected`/`cancelled`/`unavailable`；`ApprovalRequestEvent` 形状兼容；`ApprovalRequestId` 仍从根导出 | 不改 |
| 审批的 0.4 内部变化 | `ApprovalService.request` 新增 `agent/paused` + `agent/resumed`（`cua-animations` 是唯一监听方）；插件按核心语义仍**直接走 `ctx.waterfall("approval/request")`**，不能改走 `ApprovalService.request`（会被 `never` 策略短路）。主路径 `userQuestions.ask` 在 0.4 自己也会发 pause/resume | 不改门禁；回退审批路径不发 pause 仅是展示层差异，不影响裁决/不阻塞（未发现对 pause 的功能依赖）。风险低，记录备查 |
| 插件记录 | `appendPluginRecord` / `pluginRecordOf` / `isPluginRecordType`、`ignorable`、`plugin:` 命名与 `Session.snapshotEvents()` 仍在 `dsh-session-store`；`PluginRecordMap` 增补类型编译通过 | 不改；无需数据迁移 |
| 会话事件 | `sandbox/mode`、`approval/asked`、`approval/decided` 仍在 `dsh-session` | 不改 |
| `settings/document-updated` 跨语义借用 | `packages/api/remotes/src/remote-events.ts` 仍在 allowlist；`index.ts` 的 `assertJsonArgs` 只查 lossless JSON（非 honest 类型校验）；事件类型仍是 `(ns, revision: number)`，运行时第二参可带对象 | 继续可用；长期负债（平台若未来加类型校验会断），本次无新增限制 |
| `userQuestions.ask` | 仍是 `ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer>`；`{questions, agent?, signal?}` 合法。0.4 新增 `askTimed`/`wait`/`timeout`、`withPause`；`assertLiveRoot` 对显式子代理 `DELEGATED_CALLER` 在 **0.3.0-rc.1 已有**，插件 `classifyAskFailure` 原本就把它归入回退 | 不改；主会话三键卡与子代理回退语义未变 |
| `systemPrompt.context` | `AssembleContext.session`/`agent.session` 仍在，`required: true` 合法 | 不改 |
| `commands.register` | 定义/返回词汇 `success`/`error`、`rawInput` 未变 | 不改 |
| `permissionPresets` | `ctx.permissionPresets.presets` 仍是 `config.presets` 那个可写对象；`permission-presets/catalog-changed` 仍在转发 allowlist | 可选 `renamePresetLabel` 改名照旧 |
| `workingDirectory.get` | 仍同步返回会话当前提交的目录（最近 Host move / 原始 header / default）；`sandboxPolicy.resolve` 仍用它作 `workspaceRoot` | 不改，`workspaceRootOf` 同一口径 |
| `sessionQuery.listSessions` | 仍返回 `SessionRecord[]`，每条有 `header.id`/`header.parentSession` | 不改，孤儿清理仍能算 `knownSessionIds` |
| `sandboxPolicy.resolve` / `validateEscalationArgs` / `WIDER_MODES` / `ESCALATION_TARGETS` | 除新增 `parent` 外值域/首行 no-op 规则相同 | 除 T55 修复外不改 |
| `ctx.get("llm").stream` / `agentDefaultModel.currentSelection` | `stream` 的字符增量与 finish reason 形状未变；`currentSelection` 仍返回 provider/model/reasoningEffort | 不改 |
| typert `register` | `TypertContribution` 仍有 `package/face/schemas/model/invocations`；`InvocationDescriptor` 仍有 `id/service/namespace/method/invocation/parameters/result`；参数仍有 `name/wire/source/codec`；`TypertCodec` 仍有 `{mode:"src-json"}` | 不改；`verify-remote-service` 全绿 |
| Gateway 一元 RPC | `ClientConnectionRpc.call(channel, endpoint, payload, signal?)` 签名未变；Gateway 仍要求 payload 恰好是 `{args: plain object}`，endpoint 仍拆 `namespace/method`；结果仍为 `{ok,value}` 信封 | 不改；管理 RPC 仍走 `connection.rpc.call("/api", "workspaceOnly/<m>", {args})` |
| settings Remote | `settings.describe()` 返回 `{writable, hasDocument, namespaces}`；`settings.mutate(ns, ops, expectedRevision?)` 仍存在并返回 `SettingsNamespaceView`（`ns`/`revision`/`value`） | 不改；`settings-store.ts` 字段读取仍匹配 |
| `remote.models.catalog()` | `packages/api/settings-controller/src/models.ts` 仍返回 `{default, routableProviders, groups, failures}`，多出的 `auxiliarySlots`/`auxiliaryAutomatic` 被解析器忽略；efforts 仍 `{id,name,description?}` | 不改；`model-catalog.ts` 兼容 `{ok,value}` 包裹 |
| 客户端槽位 | `packages/client/ui-conversation/src/client/contract/slots.ts` + `apply.ts` 仍声明 `conversation.composer`（chain）、`conversation.input.left`（list）、`conversation.view`（list）、`conversation.session.header.actions`（list）；`ui-settings-general` 仍声明 `settings.section`（root list）；注册选项 `name/id/order/locale/label/inject` 形状未变 | T55 时这 5 个槽位都不改；T56 另加 `plugins.bundle.settings`（见文末） |
| pending 交互 | `ui-session` 的 `SessionPendingInteractionBase` 仍只有 `key/kind/sessionId`；`registerPendingInteraction(precedence)` 仍返回 publisher；`publish` 仍查重 `key`；`ui-conversation`/`ui-approval`/`ui-user-questions` 仍按 `instanceof PendingApproval/PendingQuestion` 选举；`ui-workspace/tree.ts` 的 `visiblePendingKind` 仍接受 `approval`/`plan-review`/`question` | 插件的三键卡、影子黄点、每 session 单席位不冲突，不改 |
| `uiWorkspace.openSession` / `sessions.subagentAddress` | `navigation.ts` 仍是 `openSession(target: SessionId｜SubagentAddress): void`；`ISessions.subagentAddress(id)` 仍在；`SubagentAddress` 仍有 `parentSessionId/childSessionId/mode`；`SessionSummary` 仍有 `parentId`、`displayTitle` | 不改；派发地址仍按列表行 `parentId` 拼，`subagentAddress` 优先精确化 |
| client manifest / module table | `parseDshClient` 仍只要求 `platform`（可带 `inject`/`external`/`immediately`），`manifestVersion` 在包 manifest 类型里仍是可选；`PLATFORM_MODULES` 仍登记 `react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives`；vite external 列表未变 | 不改 |
| `@deepseek-ai/dsh-client-ui-primitives` | devDep 升到 0.4.0-rc.2 后 tsc 全绿：`Button/Input/Menu/Switch/MenuEntry/IconChevronDownOutlineRegular` 与三个 Permission 图标仍导出 | 不改 |
| `ctx.locale.register/bind` | 0.4.0-rc.2 仍支持 `register(ns, {zh,en})` 与 `bind(ns)` | 不改 |
| session 列表/持久化数据 | `SessionRecord`、`SessionSummary` 形状未变；`workspace-root/change` / 会话日志格式无须迁移；`learn.sqlite3` 与 `whitelist.json` 无 schema 变化 | 无数据迁移 |

## 其他升级指南的适用性判断（0.3.0-rc.2 → 0.4.0-rc.2）

- 读了且与插件相关：`cordis-associate-colon`（暂缓迁移，理由见上）、
  `cordis-event-options`（未用布尔 prepend）、`cordis-std-timer`（未注入 timer）、
  `workspace-client-environments`（只用仍然存在的 `uiWorkspace.openSession`，
  不实现 `IWorkspaces`、不消费 `workspace/follow`）、
  `workspace-environment`（不读 `Workspace.path/status()` 或注册表）、
  `transcript-width-variables`（`WorkspaceOnlyAskCard.module.css` 的
  `--dsh-chat-content-width` 用在 **composer 的 AskCard**，输入区/停靠区按指南仍
  继承这两个变量，非 chat 正文）、`llm-type-map-declarations`（未扩展 LLM
  MessageSourceMap）、`auxiliary-models`（插件仍用 `models.catalog()` 的分组协议，
  新增辅助字段被忽略；标题配置/翻译提供方无关）、`workspace-session-stop-session-ids`
  （未用 workspace session-stop）、`input-trigger`/`client-commands`
  （仅改自定义 Web composition，本插件不是 composition）、
  `explicit-hostid-workspace-files`（未调 Workspace Files RPC）。
- 读了且不适用（插件不使用该功能/API）：`session-history-events`、
  `session-persistence-*`、`session-search-service`、`session-search-remote-stream`、
  `session-fork-*`、`subagent-fork-step`、`subagent-results`、`agent-carrier`、
  `agent-factory-start`、`agent-loop-create`、`agent-request-finish-event`、
  `agent-testing-register`、`compaction-*`、`workflow-ralph-removal`、
  `tool-registry-selector`、`exec-host-*`、`job-registry-detach`、
  `new-file-preview-removal`、`new-text-file-permissions`、`chat-tools`、
  `chat-session-stats`、`cua-*`、`computer-use-*`、`pi-ai-*`/`pi-image-dimensions`、
  `team-menu-default`、`forge-*`、`conversation-scroll-marks`、`credentials-required-at-startup`、
  `workspace-identity-by-id`、`ptc-remove-execution-mode`、`ssh-connect-timeout`、
  `session-directory-readers`（未用 `/client/directories` 入口）、`subagent-parent-options`。
- 0.4 升权继承是唯一发现的**会改变本插件门禁正确性**的变化；其余为已复核不受影响
  或本插件未使用的面（详见上表）。

## 验证记录

```sh
pnpm build                                  # tsc --noEmit + host/client vite build
pnpm test                                   # 208/208（新增 tests/escalation-gate.test.ts 14 项）
node scripts/verify-scanner.ts              # 326/326
node scripts/verify-allow-command.ts        # 38/38
node scripts/verify-learn.ts                # 98/98
node scripts/verify-session-cleanup.ts      # 14/14
node scripts/verify-second-opinion.ts       # 42/42
node scripts/verify-remote-service.ts       # 65/65
node scripts/verify-escalation-gate.ts      # 19/19（T55 新增）
node scripts/check-compat.ts --root tmp\compat\profiles\probe-0402\node_modules   # 23/23
node scripts/check-compat.ts --root tmp\compat\profiles\probe\node_modules        # 22/22（0.3.0-rc.1，11b 跳过）
node scripts/check-compat.ts               # 22/22（旧的已安装 0.3.0-rc.4，11b 跳过）
```

另外用目标源码 `evaluatePluginCompatibility` 跑了 `peerDependencies` 支持矩阵
（结果见上）。`pnpm install` 在新增 peer 后为 `Already up to date`，`pnpm-lock.yaml`
与 `package.json` 自洽。

## 遗留 / 风险

- 未在真实 0.4.0-rc.2 安装上做 UI/事件闭环冒烟（用户明确本机没有最新 rc，且不安装到
  本机 profile）。`check-compat` 的 0.4 探针是从 npm 取的真实发布产物，覆盖了
  关键词汇与文件布局，但不能替代真机上的交互验证。
- Cordis 4.3 的旧 `.` 关联键兼容层是过渡方案：0.4.0-rc.2 正常，未来版本若移除
  （指南未给日期）需要完成 `remote.settings`/`remote.session`/`remote.models`
  的 `:` 迁移，并同时评估是否还支持 0.3。
- `settings/document-updated` 携带自定义对象仍是跨语义借用（历史设计）。0.4
  转发层仍只做 lossless-JSON 检查；若平台未来按 `(ns, revision:number)` 做运行时
  校验，需要新增专用转发事件/通道（本次未改）。
- 回退审批路径是直接 waterfall，未复刻 0.4 `ApprovalService.request` 新加的
  `agent/paused` / `agent/resumed` 展示事件；不影响裁决与错误码，唯一监听方是
  cua 动画。保留为已知差异。
- 支持范围从 0.2.2-rc.x 收紧到 0.3.0-rc.1+（由 session-store 的真实依赖决定），
  README 旧表述已更正；如仍需支持 0.2.x，需要为记录通道做动态 import 回退并
  重新验证全部契约，非本次范围。

## 后续（T56）：插件详情页设置槽位

- 0.4.0-rc.2 的插件详情页有 Settings tab；`plugins.bundle.settings` 是 `kind: list / scope: root` 的槽位，owner props 为 `PluginDetailProps { subject: PluginsSubject }`，在 bundle 页 Settings tab 中位于插件自有配置之后、「包含的组件」行之前（`packages/client/ui-plugin-manager/src/client/PluginManagerPage.tsx`）。官方 `ui-settings-models` 的 `PluginModels` 是现成范例：`subject.kind === 'bundle'` 时按 `subject.pkg.name` 过滤，否则返回 `null`。
- 现有 `settings.section` 不会自动出现在这个 bundle 页：`bundleSections(pkg)` 在 `ledger.bundles.has(pkg.name)` 或 `rowModules.has(pkg.name)` 时直接返回空数组；本 bundle 的 row `workspace_only` 的 `moduleName` 等于 package name，所以被排除。
- 改动：新增 `src/client/plugin-settings.ts`（`isOwnPluginBundleSubject` 纯函数）与 `src/client/WorkspaceOnlyPluginSettings.tsx`（按 subject 过滤后委托 `WorkspaceOnlySection`）；`src/client/index.tsx` 保留全局 `settings.section` 注册，并新增 `ctx.slots.inject("plugins.bundle.settings", ...)`，复用同一 `injected` 工厂、`controller.store` 与 `load`/`select`。不改 Config、RPC、存储格式、版本号，不注册 `plugins.bundle.config`。
- 兼容：0.3.0-rc.1 没有该槽位，其 `ui-renderer` 的 `ctx.slots.inject` 在槽位未声明时只等待、不抛错；旧宿主上注册保持 inert，全局设置页照常。
- 验证：`pnpm build` 通过、`pnpm test` 213/213（新增 `tests/plugin-settings.test.ts` 5 项）、`verify-plugin-settings-slot` 14/14；`check-compat` 0.4.0-rc.2 探针 24/24（新增探测 19，0.4 才强制要求该槽位），0.3.0-rc.1 探针 22/22（打印旧宿主 note）；既有 verify 全绿（scanner 326、allow 38、learn 98、session-cleanup 14、second-opinion 42、remote-service 65、escalation-gate 19）。未安装本机 profile，实际页面由用户更新已安装插件后确认。
