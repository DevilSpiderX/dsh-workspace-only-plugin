import {realpathSync} from "node:fs";
import {basename, dirname, isAbsolute, join, resolve} from "node:path";
import z from "@deepseek-ai/schemastery";
import {CHANNEL, CHOICE, createAskFlow, DENY_CAUSE} from "./ask.ts";
import {createRemoteService} from "./remote-service.ts";
import {
    builtinAlwaysDirs,
    builtinReadOnlyAllows,
    denyMatch,
    directoryOf,
    expandHomeSpelling,
    genericTargets,
    isPlatformTempTarget,
    isPreciselyScanned,
    lexicallyWithin,
    officeKitSessionOutputDir,
    resolveDshHome,
    scanTargets,
    sensitiveMatch,
    toWindowsSpelling,
    toolAccessKind
} from "./scanner.ts";
import type {PathEntry, SensitiveConfig, SensitiveHit} from "./scanner.ts";
import {PATH_RULE} from "./scanner.ts";
import {buildEnvSnapshot, buildGateLayers, sanitizeArgsForAudit} from "./approval-audit.ts";
import {createLearnService, isLearnable, type PolicyInput} from "./learn.ts";
import {createLlmTidyService, commandNameOf} from "./llm-tidy.ts";
import {createTidyBridge} from "./llm-bridge.ts";
import {createSecondOpinionService, stableArgsFingerprint} from "./second-opinion.ts";
import type {SecondOpinionService} from "./second-opinion.ts";
import {createSecondOpinionTool, SECOND_OPINION_TOOL} from "./second-opinion-tool.ts";
import type {LearnHitInput} from "./learn.ts";
import {initSyntaxParsers} from "./shell-syntax.ts";
import {ensureScopePersisted, rootSessionIdOf, SCOPE, scopeKeyOf, sessionScope, setSessionScope} from "./session-state.ts";
import {parseAllowDirInput} from "./allow-command.ts";
import {knownSessionIds, pruneOrphanSessionDirs, PRUNE_INTERVAL_MS} from "./session-cleanup.ts";
import type {ResolveParent, Scope} from "./session-state.ts";
import {addSessionDir, mergeSessionDirs, readAllSessionEntries, readSessionDirs, removeSessionDir} from "./session-whitelist.ts";
import type {Context} from "@deepseek-ai/cordis";
import type {Session} from "@deepseek-ai/dsh-session";

/**
 * Workspace Only：一个全局开关，把每种沙箱模式（read-only / workspace-write /
 * danger-full-access / auto）的文件访问都限制在会话工作区内 —— 各模式下行为一致 ——
 * 并带有按会话旁路（任务 B）与持久的 always 白名单（任务 B），外加一份内置默认
 * 全局白名单：`<DSH_HOME>/dsh-runtimes/dsh-primary-runtime`（运行时目录）、
 * `<DSH_HOME>/skills` 与 `<DSH_AGENTS_HOME>`（默认 `~/.agents`，用户 skill 根）。
 * 内置 office-kit 插件的输出目录只豁免当前会话血缘根自己的那份（按会话 ID 的
 * sha256 前缀匹配）。另有只读内置资源：附件存储与当前可用 skill 的本地资源目录
 * （见 `builtinReadOnlyAllows`），只放宽读取、不放宽写入。这些默认值按机器、
 * 按会话在代码里解析、绝不持久化 —— home 路径与会话身份因安装而异，任何配置值
 * 都无法安全承载它。
 *
 * 整个限制就是一道门禁：`tools/pre-execute` 处理器把每个引用了会话工作区外路径的
 * 文件类调用都变成一次用户决策。主决策通道是三键提问（"仅此一次 / 总是允许该目录 /
 * 拒绝"），经 `ctx.userQuestions` 发出 —— 即 DSH 路由给权限插件的通道 —— 回退是官方
 * 的 `approval/request` waterfall，派发时不带 `ApprovalService` 的 `never` 策略短路，
 * 因此 Full access 会话同样会弹窗。携带沙箱升级请求的调用仅当官方升级流程保证会
 * 弹出自己的用户确认时才跳过门禁 —— 即请求的模式严格宽于会话当前模式（任务 T1）。
 * 重复或畸形请求在 `approveEscalation` 处零弹窗通过（`if (mode === effectiveMode) return`），
 * 因此这些调用仍要走本门禁而不是静默执行。
 *
 * 配置放在插件的 DSH 0.2 Config（持久化在活动 profile 的 `cordis.patch.yml`）里，
 * 取代已废弃的 0.1 设置通道及其 apiproxy 白名单 patch。运行时写入的字段
 * （`enabled`、`always` 及学习/LLM 字段）是 `.volatile()` 的，设置表单与本插件共享同一实时引用，
 * 经设置服务写回。
 *
 * 工作区外的写还要额外受 `workspace-write` 模式会话的内核围栏约束（此时工具的
 * `sandbox_permissions` 升权是被认可的完成路径，其本身又是另一次用户确认）。
 * 扫描器是尽力而为的词法围栏（起始路径、引号内与解释器内嵌的绝对路径、POSIX
 * 写法、盘符与 UNC 写法、`~`/`$HOME`、`..\` 逃逸）；静态看不见的读写是文档记载的
 * Level-A 残余，与 auto-mode 插件的立场一致。默认不解析符号链接（任务 T11 记载了
 * 该残余；`realpathCheck` 可选启用对词法"内部"命中的 realpath 复核）。
 *
 * 把 `workspace-write` 预设的显示名改成 "Write Only" 是可选启用的
 * （`renamePresetLabel`，默认关闭），这样除非操作者主动要求，auto-mode 插件
 * 仍能匹配原始标签。
 */

export const name = "workspace-only";
export const inject = ["permissionPresets", "tools", "settings", "systemPrompt", "commands"];

/** 任务 T4 默认值：工作区内也要询问的文件名模式，及其豁免。 */
const DEFAULT_SENSITIVE_PATTERNS = ["*.env", "*.env.*", "*.pem", "*.key", "*.p12", "*.pfx", "id_rsa*", "id_ed25519*"];
const DEFAULT_SENSITIVE_ALLOWS = ["*.env.example", "*.env.sample", "*.env.template", "*.env.defaults"];

export const Config = z.object({
    /** 门禁的主开关（运行时写入）。 */
    enabled: z.boolean().default(true).volatile(),
    /**
     * 总是放行的目录（运行时写入）。**只有全局条目**：纯字符串，处处生效
     * （在设置页管理）。
     *
     * 会话级条目（`{ session, dir }`）T25 起不再存这里 —— 持久化到
     * `<DSH_HOME>/dsh-workspace-only-plugin/sessions/<血缘根id>/whitelist.json`
     * （见 `session-whitelist.ts`）。元素 schema 仍接受 `{ session, dir }`
     * 形状：一是旧配置与迁移失败的残留仍能加载（匹配照旧生效、启动时自动
     * 重试迁移），二是**只声明字符串会让对象条目的每次设置写回都过不了
     * schemastery 校验**（"expected string but got [object Object]"）——
     * 该坑曾静默降级 ask 卡片的"总是允许该目录"（回退成仅此一次）与白名单
     * 视图的添加按钮（写入被拒）。`{ root, dir }` 是 T9 的旧项目级形状：
     * 同样仅为不炸配置加载而保留接受，**匹配与展示一律软忽略**
     * （不放行、不显示）。
     *
     * 内置默认值（全局的 `<DSH_HOME>/dsh-runtimes/dsh-primary-runtime`、
     * `<DSH_HOME>/skills`、`<DSH_AGENTS_HOME>`，以及只限当前会话血缘根的
     * `<DSH_HOME>/office-kit/outputs/session-<sha256 前 24 位>`）刻意不是这里的条目：
     * 它们在门禁时从实时环境与会话身份解析（见 `builtinAlwaysDirs` /
     * `officeKitSessionOutputDir`），因此能扛过配置替换，并在每台机器上保持正确。
     */
    always: z.array(z.union([z.string(), z.object({
        session: z.string(),
        dir: z.string()
    }).required(), z.object({
        root: z.string(),
        dir: z.string()
    }).required()])).default([]).volatile(),
    /** 工作区内也要询问的敏感文件名（任务 T4）。 */
    sensitivePatterns: z.array(z.string()).default([...DEFAULT_SENSITIVE_PATTERNS]),
    /** 在 `sensitivePatterns` 之前判定的豁免（如 `*.env.example`）。 */
    sensitiveAllowPatterns: z.array(z.string()).default([...DEFAULT_SENSITIVE_ALLOWS]),
    /** "总是允许此类文件"的回答所持久化的 pattern（运行时写入）。 */
    sensitiveAlways: z.array(z.string()).default([]).volatile(),
    /** 任务 T5：永不允许规则（目录前缀或 glob）—— 优先级最高（运行时写入）。 */
    deny: z.array(z.string()).default([]).volatile(),
    /** 把 `workspace-write` 预设改名为 "Write Only"（会与 dsh-auto-mode 之类的标签匹配器冲突）。 */
    renamePresetLabel: z.boolean().default(false),
    /** 三键提问的截止毫秒数；超时即拒绝。 */
    dialogTimeoutMs: z.number().step(1).min(1_000).default(120_000),
    /** 任务 T6：对没有应答通道的调用的快速 fail-closed 预算（毫秒；0 = 走完整条回退链）。 */
    fastDenyMs: z.number().step(1).min(0).default(0),
    /** 任务 T8：可选启用对精确 8 工具表之外工具的保守扫描。 */
    scanAllTools: z.boolean().default(false),
    /** 任务 T8：从保守扫描中豁免的工具（误报逃生口）。 */
    scanIgnoreTools: z.array(z.string()).default([]),
    /**
     * 任务 T11：通过 `fs.realpath` 复核词法"内部"命中，使工作区内指向工作区外
     * 真实目标的符号链接仍被询问。每个引用路径多花一次同步 fs 调用，因此默认关闭
     * （保持围栏纯词法，与 MiMo 的 `AppFileSystem.contains` 一致）。
     */
    realpathCheck: z.boolean().default(false),
    /** 无感学习层：从三键判决自动归纳形态豁免（无任何新 UI；总开关）。 */
    learnFromDecisions: z.boolean().default(true),
    /** 学习层自动豁免的放行阈值（且用户拒绝必须为 0；deny 即回撤）。 */
    learnThreshold: z.number().step(1).min(2).default(3),
    /** 学习事件（learn.sqlite3 的 hit_events）保留天数，定期压实。 */
    learnRetentionDays: z.number().step(1).min(1).default(90),
    // T39 L2：审批意图自动通过（从既有判决归纳特征分层统计，置信达标自动放行）。
    // T40：扩义为「学习结果自动审批」总闸——false 时 L1 形态豁免与 L2 自动通过
    // 一律不作用（每次照常弹窗），但学习（记账/归纳/LLM 整理）照常继续。
    autoApproveFromHistory: z.boolean().default(true).volatile(),
    autoApproveThreshold: z.number().min(0.5).max(1).step(0.01).default(0.95).volatile(),
    autoApproveMinSamples: z.number().step(1).min(1).default(5).volatile(),
    // 敏感目标默认永不自动通过；置 true 由用户自担（敏感面仍过 deny 规则）。
    autoApproveSensitive: z.boolean().default(false).volatile(),
    // T39 LLM 整理：可开关；模型 "auto" = 跟随用户当前模型，或 "provider::model" 显式指定。
    llmAssist: z.boolean().default(true).volatile(),
    /**
     * **插件级通用模型**（T49 起明确语义）：插件内所有需要模型的功能共用这一份
     * ——LLM 整理（上面的 `llmAssist`）与超时后的二次复核（下面的
     * `llmSecondOpinion`）。设置页把它显示为独立的「插件用模型」区块，**不再**
     * 嵌在「学习与自动整理」分组里。
     *
     * **字段名刻意不改**（仍是 `llmModel`）：改名会让老配置里已选的模型变成孤儿
     * 键，必须写迁移 + 回退兜底才能不丢；本次需求只是"换位置 + 换显示名"，保持
     * 字段名即零迁移、用户已选模型原样继续生效。新增任何需要大模型的功能都必须
     * 读这个字段，**不得**再加第二份模型配置。
     *
     * `"auto"` = 跟随用户当前模型；`"provider::model"` = 显式指定。
     */
    llmModel: z.string().default("auto").volatile(),
    /** 插件级通用模型的推理等级（`"default"` 或模型支持的档位名）。 */
    llmReasoningEffort: z.string().default("default").volatile(),
    /**
     * T48：**超时拒绝**后的二次审批（默认关闭）。
     *
     * 超时（`workspace-only/timeout`）只是"没人应答"的 fail-closed，不是用户表态，
     * 因此允许 agent 调用 `workspace_only_second_opinion` 请模型复核一次；
     * 用户明确拒绝（`user-denied`/`user-rejected`）永不进入复核。模型直接复用
     * 上面的插件级通用模型（`llmModel`/`llmReasoningEffort`），**不新增模型配置**。
     *
     * 关闭时该工具不进 agent 可见的工具列表（`ctx.tools.register` 的 `when`），
     * 且即使被直接调用也立即返回：不发起任何 LLM 请求、不写任何记录。
     */
    llmSecondOpinion: z.boolean().default(false).volatile()
});

/**
 * `apply` 的配置读取面。schemastery 的输出类型不体现 `.volatile()` 的运行时
 * 引用包装（读到的可能是 `.get()` 引用），因此字段一律按 `unknown` 读、经
 * {@link readVolatile} 解引用——这是运行时的真实形状。
 */
export interface PluginConfigInput {
    readonly enabled?: unknown;
    readonly always?: unknown;
    readonly sensitivePatterns?: unknown;
    readonly sensitiveAllowPatterns?: unknown;
    readonly sensitiveAlways?: unknown;
    readonly deny?: unknown;
    readonly renamePresetLabel?: unknown;
    readonly dialogTimeoutMs?: unknown;
    readonly fastDenyMs?: unknown;
    readonly scanAllTools?: unknown;
    readonly scanIgnoreTools?: unknown;
    readonly realpathCheck?: unknown;
    readonly learnFromDecisions?: unknown;
    readonly learnThreshold?: unknown;
    readonly learnRetentionDays?: unknown;
    readonly autoApproveFromHistory?: unknown;
    readonly autoApproveThreshold?: unknown;
    readonly autoApproveMinSamples?: unknown;
    readonly autoApproveSensitive?: unknown;
    readonly llmAssist?: unknown;
    readonly llmModel?: unknown;
    readonly llmReasoningEffort?: unknown;
    readonly llmSecondOpinion?: unknown;
}

/** 读取 `.volatile()` 引用（或已是普通值的值）。 */
function readVolatile(value: unknown): unknown {
    return value !== null && typeof value === "object" && typeof (value as {get?: unknown}).get === "function"
        ? (value as {get: () => unknown}).get()
        : value;
}

// `@deepseek-ai/dsh-sandbox` 的升权语义，此处内联（本插件不依赖该包；
// scripts/check-compat.mjs 探测 11 会对照真实安装重新核实这些形状）：
// - `ESCALATION_TARGETS` —— 升权目标模式的闭合 schema 枚举；
// - `WIDER_MODES` —— 执行时检查的严格更宽阶梯；
// - `approveEscalation`：`if (mode === effectiveMode) return effectiveMode;`
//   重复请求零弹窗返回当前模式，只有严格更宽的才会弹出审批对话框。
const ESCALATION_TARGETS: ReadonlySet<string> = new Set(["workspace-write", "danger-full-access"]);
const WIDER_MODES: Readonly<Record<string, readonly string[]>> = {
    "read-only": ["workspace-write", "danger-full-access"],
    "workspace-write": ["danger-full-access"]
};
const STANDING_MODES: ReadonlySet<string> = new Set(["read-only", "workspace-write", "danger-full-access"]);

/**
 * 会话当前的工作区根（0.3.0-rc.1 语义）。
 *
 * `session.header.cwd` 是**创建时**的原始项目目录，会话内经 `workspace-root/change`
 * 可以换目录（worktree 等）；平台的沙箱围栏与 `sandboxPolicy.resolve()` 都以
 * `ctx.workingDirectory.get(session)` 为当前根（`dsh-sandbox-policy` 自己就是
 * `workingDirectory.get(session) ?? header.cwd`）。本插件必须与平台同一口径，
 * 否则会话切换目录后门禁边界会错位：旧目录被当内部静默放行、新目录被当外部多问。
 *
 * 服务缺席（精简 composition）或抛错时回落 `header.cwd` —— 方向是**不放宽**：
 * 原项目目录仍然是合法边界，不会凭空把外部目录认成内部。
 */
function workspaceRootOf(ctx: Context, session: Session | undefined): string | undefined {
    if (session === void 0) return void 0;
    try {
        // workingDirectory 是可选注入服务，类型在未钉进 devDeps 的包里，按最小形状收窄。
        const service = ctx.get("workingDirectory") as {get?: (session: Session) => unknown} | undefined;
        const current = typeof service?.get === "function" ? service.get(session) : void 0;
        if (typeof current === "string" && current !== "") return current;
    } catch {
        // 服务异常按缺席处理，回落 header。
    }
    return session.header?.cwd;
}

/**
 * 会话当前的沙箱模式，经 `ctx.sandboxPolicy.resolve({ session })` 获取
 * （与执行强制时调用的是同一个接口）。策略服务缺席或抛错时返回 `undefined` ——
 * 决策 D1：不确定时绝不跳过。
 */
function standingModeOf(ctx: Context, session: Session | undefined): string | undefined {
    try {
        // sandboxPolicy 是注入服务，类型在未钉进 devDeps 的包里，按最小形状收窄。
        const policy = ctx.get("sandboxPolicy") as {resolve?: (input: {session?: Session}) => {mode?: unknown} | undefined} | undefined;
        if (policy === void 0 || typeof policy.resolve !== "function") return void 0;
        const mode = policy.resolve(session === void 0 ? {} : {session})?.mode;
        return typeof mode === "string" && STANDING_MODES.has(mode) ? mode : void 0;
    } catch {
        return void 0;
    }
}

/**
 * 仅当官方升级流程保证会为这次调用弹出自己的用户确认时返回 true，即跳过本门禁
 * 不会丢失一次人工决策：有效的升权配对（`sandbox_permissions` 在闭合目标枚举内 +
 * 非空 `justification`）且目标严格宽于会话当前模式。重复（相等）与更窄的请求在
 * 上游绝不弹窗 —— `approveEscalation` 不经审批直接返回当前模式或抛错 —— 因此它们
 * 必须走本门禁（任务 T1）。
 */
function isGuaranteedEscalationPrompt(ctx: Context, session: Session | undefined, args: Record<string, unknown>): boolean {
    const requested = args.sandbox_permissions;
    if (typeof requested !== "string" || !ESCALATION_TARGETS.has(requested)) return false;
    const justification = args.justification;
    if (typeof justification !== "string" || justification.trim() === "") return false;
    const standing = standingModeOf(ctx, session);
    if (standing === void 0) return false;
    return (WIDER_MODES[standing] ?? []).includes(requested);
}

/** 供设置表面展示的最近 ask 目录（仅显示元数据）。 */
const RECENT_LIMIT = 20;

/** 一条最近询问记录（设置页展示元数据）。 */
interface RecentAsk {
    dir: string;
    toolName: string;
    at: number;
}

/**
 * 任务 T11：经最深的现存祖先目录规范化路径，再把缺失的尾巴接回去
 * （MiMo 的 `realpathBestEffort`），这样尚未创建的写目标仍能穿过符号链接父目录
 * 解析。`fs.realpathSync`（刻意不用 `.native`）是跨平台原语：Linux/macOS 上是
 * `realpath(3)` 语义，Windows 上是 `GetFinalPathNameByHandleW`（junction 与
 * 符号链接都能解析；`.native` 可能返回 `\\?\` 前缀写法）。任何失败都返回
 * `undefined` —— 调用方按 fail-closed 处理，即当作外部。
 */
function canonicalizeBestEffort(target: string): string | undefined {
    if (target === "") return void 0;
    const tail: string[] = [];
    let head = target;
    for (let depth = 0; depth < 64; depth += 1) {
        try {
            const real = realpathSync(head);
            return tail.length === 0 ? real : join(real, ...tail.slice().reverse());
        } catch (err) {
            // ENOENT 向上走一级；其他任何错误（以及根本身消失）都是硬失败。
            if ((err as {code?: unknown} | null)?.code !== "ENOENT") return void 0;
            const parent = dirname(head);
            if (parent === head) return void 0;
            tail.push(basename(head));
            head = parent;
        }
    }
    return void 0;
}

/**
 * 任务 T11：当词法围栏判为内部的路径实际解析到 root 之外时返回 true ——
 * 即指向工作区外的工作区符号链接。两侧都做规范化（root 本身可能是符号链接，
 * 如 macOS 的 `/tmp` -> `/private/tmp`），最终包含判定复用 `lexicallyWithin`，
 * 这样 win32 的大小写/盘符/UNC 语义成立，磁盘上的大小写差异无关紧要。
 * 任何解析失败都算外部（fail-closed）。
 *
 * 任务 T41：Windows 宿主上先把 MSYS 盘符写法（`/c/Code/x`）归一为盘符写法 ——
 * 宿主的 `path.resolve`/`realpathSync` 会把 `/c/...` 解析到**当前盘根**下的
 * `c` 目录（`D:\c\Code\x`），逐级上溯后必然被判成工作区外。
 */
function escapesViaRealpath(target: string, root: string): boolean {
    const value = process.platform === "win32" ? toWindowsSpelling(target) : target;
    const abs = isAbsolute(value) ? value : resolve(root, value);
    const realTarget = canonicalizeBestEffort(abs);
    const realRoot = canonicalizeBestEffort(root);
    if (realTarget === void 0 || realRoot === void 0) return true;
    return !lexicallyWithin(realTarget, realRoot);
}

/**
 * 任务 T14：门禁针对单个会话档位的运行时上下文叙述。
 *
 * 平台会把自己的 `sandbox:policy`（"danger-full-access … does not restrict file
 * modifications"）、`approval:policy`（"approval prompts are disabled … rejected
 * automatically"）与委派条款（"permission scope … cannot be widened"）拼进同一份
 * 运行时上下文快照。并排读下来它们互相抵消 —— 模型无法判断工作区外的写到底会
 * 弹窗、被拒还是静默执行。因此每个变体都以显式的优先级断言开头：门禁生效期间
 * 它的规则压过上面任何冲突措辞。工具表与 `toolAccessKind` 完全一致（shell 始终
 * 算写），并列出生效的 always 白名单，让模型知道哪些目录永不弹窗。
 */
function narrationFor(scope: Scope, dirs: unknown, secondOpinionOn = false): string {
    const list = Array.isArray(dirs) ? dirs : [];
    const granted = list.length === 0
        // language=markdown
        ? "`none`"
        // language=markdown
        : `${list.slice(0, 20).map(i => `\`${i}\``).join(", ")}${list.length > 20 ? ` (+${list.length - 20} more)` : ""}`;
    // language=markdown
    const override = "Workspace Only is ACTIVE for this session and OVERRIDES every sandbox/approval statement above — where they conflict with this paragraph, this paragraph wins.";
    // 两个限制性档位共有的规则（完全放开不含）。
    // language=markdown
    const never = " Rules that never relax: sensitive files (`*.env`, `*.pem`, `*.key`, …) ask even INSIDE the workspace; deny (`never-allow`) rules beat every scope and whitelist entry and cannot be granted. An unanswered card or a timeout DENIES the call (fail closed). Do not try to bypass this gate with `sandbox_permissions` — it is skipped only when the official escalation prompt is guaranteed to appear; a repeated or identical escalation request still hits this card. When a card appears, wait for the user's decision: never guess its outcome, never retry a denied call unchanged, and if this scope forbids access you need, state the limitation to the user instead of fighting the gate.";
    // language=markdown
    const always = ` Always-allowed directories (granted WITHOUT a prompt): ${granted}.`;
    // T48：开关开启时才叙述二次审批通道（关闭时工具根本不可见，叙述只会误导）。
    // 措辞刻意把"用户拒绝不可翻案"写死：模型看得见这条规则，才不会拿它当重试借口。
    // language=markdown
    const secondOpinion = secondOpinionOn
        ? ` A call denied by TIMEOUT (\`info.code = workspace-only/timeout\`, meaning nobody answered) may be escalated once through \`${SECOND_OPINION_TOOL}\`: a model reviews exactly that call and may grant a single retry, valid once within 5 minutes. A call the user denied (\`workspace-only/user-denied\`) or rejected (\`workspace-only/user-rejected\`) can NEVER be escalated — ask the user instead. Sensitive files are excluded from that review as well.`
        : "";
    if (scope === SCOPE.outsideWrite) {
        // language=markdown
        return `${override} Scope: 完全放开 (\`fully released\`): file access outside the session workspace runs WITHOUT the Workspace Only prompt for every tool — the user released this session. Sensitive files (\`*.env\`, \`*.pem\`, \`*.key\`, …) still ask in every case, and deny (\`never-allow\`) rules still block.`;
    }
    if (scope === SCOPE.outsideRead) {
        // language=markdown
        return `${override} Scope: 工作区外只读 (\`outside-read\`): READ-only tools (\`read\`, \`read_image\`, \`glob\`, \`grep\`) may freely READ outside-workspace paths; write and edit still ask before touching an outside path. Command-line tools (\`bash\`, \`pwsh\`) always count as WRITES — command text cannot be told apart statically, so ANY outside path inside a shell command asks the user even when the command only reads. Any other tool counts as a write too.${always}${never}${secondOpinion}`;
    }
    // language=markdown
    return `${override} Scope: 仅工作区内 (\`workspace-only\`): every file access OUTSIDE the session workspace asks the user on a three-choice card (\`allow once\` / \`always allow this directory\` / \`deny\`) — in every sandbox mode, and even when the approval policy is never. Inside the workspace runs normally except sensitive files.${always}${never}${secondOpinion}`;
}

/** 白名单条目解析结果：`kind` 是匹配与去重键的判别依据。 */
interface AlwaysEntryParsed {
    readonly kind: "global" | "session" | "legacy";
    readonly session: string | undefined;
    readonly root: string | undefined;
    readonly dir: string;
}

export function apply(ctx: Context, config: PluginConfigInput = {}): void {
    const isEnabled = (): boolean => readVolatile(config.enabled) === true;
    /**
     * 一条白名单条目。三种形状：全局字符串、`{ session, dir }` 会话级条目
     *（T20，session=主会话血缘根 id）、`{ root, dir }` 旧项目级条目（T9，
     * 软忽略，仅保留在配置里不炸加载）。`kind` 是匹配与去重键的判别依据。
     */
    const alwaysEntry = (entry: unknown): AlwaysEntryParsed | undefined => {
        if (typeof entry === "string" && entry !== "") return {
            kind: "global",
            session: void 0,
            root: void 0,
            dir: entry
        };
        if (entry !== null && typeof entry === "object") {
            const record = entry as {dir?: unknown; session?: unknown; root?: unknown};
            if (typeof record.dir === "string" && record.dir !== "") {
                if (typeof record.session === "string" && record.session !== "") {
                    return {kind: "session", session: record.session, root: void 0, dir: record.dir};
                }
                return {
                    kind: "legacy",
                    session: void 0,
                    root: typeof record.root === "string" && record.root !== "" ? record.root : void 0,
                    dir: record.dir
                };
            }
        }
        return void 0;
    };
    const alwaysKey = (entry: unknown): string => {
        const parsed = alwaysEntry(entry);
        return parsed === void 0 ? "" : `${parsed.kind}:${parsed.session ?? parsed.root ?? ""}|${parsed.dir}`;
    };
    const alwaysList = (): unknown[] => {
        const value = readVolatile(config.always);
        return Array.isArray(value) ? value.filter((entry) => alwaysEntry(entry) !== void 0) : [];
    };
    const stringList = (value: unknown, fallback: readonly string[]): string[] => {
        const list = readVolatile(value);
        return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === "string") : [...fallback];
    };
    /** 任务 T4 的敏感文件匹配器输入（patterns 是普通值，always 是 volatile）。 */
    const sensitiveConfigOf = (): SensitiveConfig => ({
        patterns: stringList(config.sensitivePatterns, DEFAULT_SENSITIVE_PATTERNS),
        allowPatterns: stringList(config.sensitiveAllowPatterns, DEFAULT_SENSITIVE_ALLOWS),
        alwaysPatterns: stringList(config.sensitiveAlways, [])
    });
    /** 任务 T5 的 deny 规则（运行时写入）。 */
    const denyList = (): string[] => stringList(config.deny, []);
    const timeoutMs = (): number | undefined => {
        const value = readVolatile(config.dialogTimeoutMs);
        return typeof value === "number" ? value : void 0;
    };
    const recentAsks: RecentAsk[] = [];
    const settingsOf = (): {update: (id: string, patch: Record<string, unknown>) => Promise<unknown>} | undefined => {
        try {
            // settings 是注入服务，类型在未钉进 devDeps 的包里，按最小形状收窄。
            return ctx.get("settings") as {update: (id: string, patch: Record<string, unknown>) => Promise<unknown>} | undefined;
        } catch {
            return void 0;
        }
    };

    /** 经设置服务持久化 Config 补丁（profile cordis.patch.yml）。 */
    async function writeConfig(patch: Record<string, unknown>): Promise<void> {
        const settings = settingsOf();
        if (settings === void 0 || typeof settings.update !== "function") throw new Error("settings service is unavailable");
        await settings.update("workspace-only", patch);
    }

    async function allowAlways(dir: string, session?: Session | undefined): Promise<"session" | "global"> {
        const normalized = String(dir);
        // ask 卡片与会话页的授权绑授权会话的**血缘根**（主会话 id，T20）：
        // 主会话及其子代理共享一批条目，不同主会话互相隔离。T25 起这类条目
        // 持久化到会话白名单文件（`sessions/<血缘根id>/whitelist.json`），
        // 不再写进 Config.always。设置页的授权（无 session）保持全局条目；
        // 解析不到会话时同样降级为全局条目（设置页可见可删），绝不静默写成
        // 永不生效的孤儿条目。返回写入位置，供调用方如实叙述（T30 命令文案）。
        const scoped = rootSessionIdOf(session, resolveParent);
        if (typeof scoped === "string" && scoped !== "") {
            await addSessionDir(scoped, normalized);
            return "session";
        }
        const key = alwaysKey(normalized);
        const next = [...alwaysList().filter((item) => alwaysKey(item) !== key), normalized];
        await writeConfig({always: next});
        return "global";
    }

    /** 任务 T4：持久化一条敏感 pattern（"总是允许此类文件"）。 */
    async function allowPattern(pattern: string): Promise<void> {
        const normalized = String(pattern);
        const current = stringList(config.sensitiveAlways, []);
        const next = [...new Set([...current, normalized])];
        await writeConfig({sensitiveAlways: next});
    }

    /** 任务 T5：持久化一条永不允许规则（目录前缀或 glob）。 */
    async function addDeny(entry: string): Promise<void> {
        const normalized = String(entry);
        const next = [...new Set([...denyList(), normalized])];
        await writeConfig({deny: next});
    }

    async function removeDeny(entry: string): Promise<void> {
        const normalized = String(entry);
        const next = denyList().filter((item) => item !== normalized);
        await writeConfig({deny: next});
    }

    async function removeAlways(entry: unknown): Promise<void> {
        // 会话级条目（`{session, dir}`）删白名单文件；顺手清掉同 key 的
        // 迁移残留（Config 里可能还留着迁移失败的旧条目）。其余形状
        //（全局字符串、legacy `{root, dir}`）删 Config。
        const parsed = alwaysEntry(entry);
        if (parsed !== void 0 && parsed.kind === "session" && typeof parsed.session === "string" && parsed.session !== "") {
            await removeSessionDir(parsed.session, parsed.dir);
            const key = alwaysKey(entry);
            const current = alwaysList();
            const next = current.filter((item) => alwaysKey(item) !== key);
            if (next.length !== current.length) await writeConfig({always: next});
            return;
        }
        const key = alwaysKey(entry);
        const next = alwaysList().filter((item) => alwaysKey(item) !== key);
        await writeConfig({always: next});
    }

    function noteRecent(dir: string, toolName: string): void {
        const entry: RecentAsk = {dir: String(dir), toolName, at: Date.now()};
        const index = recentAsks.findIndex((item) => item.dir === entry.dir);
        if (index >= 0) recentAsks.splice(index, 1);
        recentAsks.unshift(entry);
        if (recentAsks.length > RECENT_LIMIT) recentAsks.length = RECENT_LIMIT;
    }

    /**
     * 当前 agent 可用 skill 的本地资源目录（`resourceBase.kind === "directory"`，
     * 且没有 `host`——远程执行宿主的目录不在本地路径语义内）。这些目录用于让模型
     * 按 skill 正文的指引读取 references / 脚本等资源，只作只读内置豁免。
     * skills 服务缺席、无 agent、发现失败或形状异常都返回空列表（fail-closed）。
     */
    async function localSkillResourceDirs(agent: unknown, cwd: string): Promise<string[]> {
        const registry = ctx.get("skills") as {
            list?: (options: {scope?: unknown; cwd?: string}) => Promise<readonly unknown[]>
        } | undefined;
        if (registry === undefined || typeof registry.list !== "function" || agent === undefined) return [];
        try {
            const list = await registry.list({scope: agent, cwd});
            if (!Array.isArray(list)) return [];
            const dirs = new Set<string>();
            for (const item of list) {
                if (item === null || typeof item !== "object") continue;
                const base = (item as {resourceBase?: unknown}).resourceBase;
                if (base === null || typeof base !== "object") continue;
                const record = base as {kind?: unknown; path?: unknown; host?: unknown};
                if (record.kind !== "directory" || typeof record.path !== "string" || record.path === "" || record.host !== undefined) continue;
                if (!isAbsolute(record.path)) continue;
                const absolute = resolve(record.path);
                // 资源根至少要到某个具体目录；拒绝把文件系统根当成 skill base
                // （正常 provider 不会给出这种形状，异常时宁可多问）。
                if (dirname(absolute) === absolute) continue;
                dirs.add(absolute);
            }
            return [...dirs];
        } catch {
            return [];
        }
    }

    /** 白名单命中：目标位于某条 always 目录之内（T3 两侧展开；T20 先比条目归属会话）。 */
    function alwaysAllows(target: string, session: Session | undefined): boolean {
        const resolved = expandHomeSpelling(target) ?? target;
        // 内置默认全局白名单（`<DSH_HOME>/dsh-runtimes/dsh-primary-runtime`，按机器解析）
        // 像全局条目一样放行 —— 代码解析、绝不持久化，因此没有设置会烘焙出错误路径，
        // 也没有条目会被误删。deny 规则仍然压过它（它们在门禁里更早返回），敏感文件
        // 维度也不受影响（D5：目录授权从不放行敏感 ask）。
        if (builtinAlwaysDirs().some((dir) => lexicallyWithin(resolved, dir))) return true;
        // 解析不到会话身份时，会话级条目与 office-kit 输出目录一律不命中（fail-closed 收紧）。
        const sessionKey = rootSessionIdOf(session, resolveParent);
        // 内置 office-kit 的输出目录只豁免当前会话血缘根自己的那份：目录名是会话 ID
        // 的 sha256 前缀，其他会话的目录（以及 outputs/office-kit 根）仍在门禁之内。
        // 子代理与主会话同一血缘根，共享同一个输出目录。
        const officeKitDir = officeKitSessionOutputDir(sessionKey);
        if (officeKitDir !== undefined && lexicallyWithin(resolved, officeKitDir)) return true;
        // T20：会话级条目只在自己的主会话（血缘根）下放行；旧 `{root, dir}`
        // 项目级条目（legacy）软忽略——不匹配；全局字符串条目处处生效。
        // Config 里的 `{session, dir}` 只剩迁移失败的残留（T25），照旧匹配，
        // 因此迁移完成前授权不会闪断。
        const configHit = alwaysList().some((raw) => {
            const entry = alwaysEntry(raw);
            if (entry === void 0) return false;
            if (entry.kind === "session" && entry.session !== sessionKey) return false;
            if (entry.kind === "legacy") return false;
            return lexicallyWithin(resolved, expandHomeSpelling(entry.dir) ?? entry.dir);
        });
        if (configHit) return true;
        // T25：会话级条目的正源是白名单文件（每次判定实时读）。
        if (typeof sessionKey !== "string" || sessionKey === "") return false;
        return readSessionDirs(sessionKey).some((dir) => lexicallyWithin(resolved, expandHomeSpelling(dir) ?? dir));
    }

    /**
     * 任务 T14：对某个会话生效的 always 目录，供运行时上下文叙述使用 ——
     * 内置默认值加全局条目加该会话（血缘根）的会话级条目（白名单文件 +
     * Config 残留）。匹配方式与 {@link alwaysAllows} 相同，只是不做路径
     * 包含判定。
     */
    function activeAlwaysDirs(session: Session | undefined): string[] {
        const dirs = builtinAlwaysDirs();
        const sessionKey = rootSessionIdOf(session, resolveParent);
        const officeKitDir = officeKitSessionOutputDir(sessionKey);
        if (officeKitDir !== undefined && !dirs.includes(officeKitDir)) dirs.push(officeKitDir);
        for (const raw of alwaysList()) {
            const entry = alwaysEntry(raw);
            if (entry === void 0 || entry.kind === "legacy") continue;
            if (entry.kind === "session" && entry.session !== sessionKey) continue;
            if (!dirs.includes(entry.dir)) dirs.push(entry.dir);
        }
        if (typeof sessionKey === "string" && sessionKey !== "") {
            for (const dir of readSessionDirs(sessionKey)) {
                if (!dirs.includes(dir)) dirs.push(dir);
            }
        }
        return dirs;
    }

    /**
     * 管理快照的全量白名单：Config 条目（全局字符串、迁移残留、legacy）
     * 加全部会话白名单文件条目，按 {@link alwaysKey} 去重（同 key 保留一份，
     * 形状都是 `{session, dir}`，客户端展示无感知）。
     */
    function mergedAlwaysList(): unknown[] {
        const seen = new Set<string>();
        const merged: unknown[] = [];
        for (const entry of [...alwaysList(), ...readAllSessionEntries()]) {
            const key = alwaysKey(entry);
            if (key === "" || seen.has(key)) continue;
            seen.add(key);
            merged.push(entry);
        }
        return merged;
    }

    /**
     * T25 一次性迁移：把 Config 里残留的 `{ session, dir }` 会话级条目搬进
     * 会话白名单文件，并从 Config 移除。按血缘根 id 分组、逐组提交：某组写
     * 文件失败只影响该组（条目留在 Config 里继续生效，下次启动自动重试），
     * 绝不丢授权。启动时 fire-and-forget；迁移完成前的读取路径合并两边
     * （按 key 去重），因此竞态窗口内条目也不会闪断或重复展示。
     */
    async function migrateSessionWhitelist(): Promise<void> {
        const groups = new Map<string, string[]>();
        for (const item of alwaysList()) {
            const entry = alwaysEntry(item);
            if (entry === void 0 || entry.kind !== "session" || typeof entry.session !== "string" || entry.session === "") continue;
            const dirs = groups.get(entry.session) ?? [];
            if (!dirs.includes(entry.dir)) dirs.push(entry.dir);
            groups.set(entry.session, dirs);
        }
        for (const [rootId, dirs] of groups) {
            try {
                await mergeSessionDirs(rootId, dirs);
            } catch (error) {
                console.warn(`[workspace-only] session whitelist migration failed for ${rootId}; keeping ${dirs.length} entr${dirs.length === 1 ? "y" : "ies"} in Config`, error);
                continue;
            }
            // 文件已落盘才清 Config（读改写当前值，避免误删迁移期间的并发改动）。
            try {
                const keys = new Set(dirs.map((dir) => alwaysKey({session: rootId, dir})));
                const current = alwaysList();
                const next = current.filter((item) => !keys.has(alwaysKey(item)));
                if (next.length !== current.length) await writeConfig({always: next});
            } catch (error) {
                // 清理失败无害：读取路径按 key 去重，下次启动再清。
                console.warn(`[workspace-only] session whitelist migration cleanup failed for ${rootId}; duplicates stay de-duplicated at read time`, error);
            }
        }
    }

    // 可选启用的 `workspace-write` 预设显示名改写。改完要广播
    // `permission-presets/catalog-changed`（平台目录缓存失效信号）：已连接的
    // composition 只在收到该通知后重读目录，否则界面仍显示旧标签。
    if (config.renamePresetLabel === true) {
        const presets = ctx.permissionPresets.presets;
        const preset = presets["workspace-write"];
        if (Object.hasOwn(presets, "workspace-write") && preset !== void 0) {
            preset.name = "Write Only";
            try {
                ctx.emit("permission-presets/catalog-changed");
            } catch {
                // 通知丢了下一次目录刷新会补上；改名本身已生效。
            }
        }
    }

    // 子代理子会话以一次性快照继承父会话档位（创建时语义，与平台的委派沙箱与
    // 审批 seed 一致）：session-state 经这个解析器走父链，并把结果钉在子会话
    // 自己的日志上。
    const resolveParent: ResolveParent = (id) => resolveSession(ctx, id);

    /**
     * T48：超时后的二次审批开关（`llmSecondOpinion` ∧ 主开关 `enabled`）。
     *
     * 定义在叙述注册**之前**：叙述文案要在每步组装 prompt 时读它（延迟求值，
     * 但把声明提前能避免任何"块作用域求值时序"的隐式假设）。关闭时：
     * 工具不进 agent 可见工具列表、叙述不提这个通道、门禁不登记也不消费令牌。
     */
    const secondOpinionOn = (): boolean => isEnabled() && readVolatile(config.llmSecondOpinion) === true;

    // 叙述（任务 T14）：模型必须知道门禁生效且压过平台自己的 sandbox/approval
    // 条款、哪些工具在本会话档位下算读或写，以及哪些目录永不弹窗。
    ctx.systemPrompt.context({
        name: "workspace-only",
        // 排在平台的 sandbox:policy（110）/ approval:policy（115）与委派条款
        // （120/125）之后，这样这一段读起来是权限的最后 —— 也是最终 —— 话语权。
        order: 126,
        // 这是权限叙述，不是可选的运行时杂项：composition 关掉
        // `includeRuntimeContext` 时也必须留下（0.3.0-rc.1 的 `required`）。
        required: true,
        text: (context) => {
            // 0.3.0-rc.1 的 AssembleContext 带 `session`；更早版本只有经
            // `@deepseek-ai/dsh-agent` 声明合并进来的 `agent`，两者都读，
            // 拿不到会话就不叙述（fail-safe：叙述只是提示，门禁本身不看它）。
            const session = context.session ?? context.agent?.session;
            if (session === void 0 || !isEnabled()) return "";
            const scope = sessionScope(session, resolveParent);
            return narrationFor(scope, activeAlwaysDirs(session), secondOpinionOn());
        }
    });

    // 无感学习层（learn.sqlite3，`learn.ts`/`learn-db.ts`）：从既有三键判决
    // 按形态签名自动归纳豁免。安全边界与 fail-safe 见 learn.ts 头注释 ——
    // 门禁的 fail-closed 正确性从不依赖学习层。
    const learnService = createLearnService(join(resolveDshHome(), "dsh-workspace-only-plugin", "learn.sqlite3"), {
        enabled: () => readVolatile(config.learnFromDecisions) === true,
        threshold: () => {
            const value = readVolatile(config.learnThreshold);
            return typeof value === "number" ? value : 3;
        },
        retentionDays: () => {
            const value = readVolatile(config.learnRetentionDays);
            return typeof value === "number" ? value : 90;
        },
        // T39 L2：审批意图自动通过（`decidesAutoApprove` 的三条件见 learn.ts）。
        autoApprove: () => readVolatile(config.autoApproveFromHistory) === true,
        autoApproveThreshold: () => {
            const value = readVolatile(config.autoApproveThreshold);
            return typeof value === "number" && Number.isFinite(value) ? value : 0.95;
        },
        autoApproveMinSamples: () => {
            const value = readVolatile(config.autoApproveMinSamples);
            return typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : 5;
        }
    });
    ctx.effect(() => () => learnService.close(), "workspace-only: learn db");

    // T39：LLM 自动整理学习数据（llm-tidy.ts）。异步、失败不阻塞门禁；
    // 产物只落 llm_group_rules 的组 matcher（LLM 只整理不裁决，计数全部
    // 服务端实算）。模型 "auto" 跟随 `agentDefaultModel.currentSelection()`。
    // 任务 T42：`llm`/`agentDefaultModel` 是 **可选 cordis Service**，未 inject 时
    // 属性访问会被 proxy 直接抛 `cannot get property "…" without inject`（可选链
    // 挡不住）。经 `ctx.get()` 取用（同 `sandboxPolicy`/`typert`/`userQuestions`），
    // 服务缺席时降级为可读失败而不是抛 inject 错误。详见 `llm-bridge.ts`。
    const tidyBridge = createTidyBridge(ctx);
    const tidyService = createLlmTidyService({
        // 取值函数而不是库对象：`openLearnDb` 是异步的，装配时
        // `learnService.db` 还是 `UNAVAILABLE` 快照（「立即整理」恒定
        // `failed — db unavailable` 的根因）。配合 ready 信号等就绪。
        db: () => learnService.db,
        ready: learnService.ready,
        askModel: tidyBridge.askModel,
        resolveDefaultModel: tidyBridge.resolveDefaultModel,
        onApplied: () => learnService.reload()
    }, {
        assist: () => readVolatile(config.llmAssist) !== false,
        model: () => {
            const value = readVolatile(config.llmModel);
            return typeof value === "string" && value.length > 0 ? value : "auto";
        },
        reasoningEffort: () => {
            const value = readVolatile(config.llmReasoningEffort);
            return typeof value === "string" && value.length > 0 ? value : "default";
        }
    });
    // 防抖触发（每 tick 只检查不真跑；新审批事件 ≥20 条或距上次 ≥24h 才跑，
    // 见 llm-tidy.ts 的 TIDY_* 常量）。手动「立即整理」走 Remote runLlmTidy。
    const tidyTimer = setInterval(() => tidyService.tick(), 3_600_000);
    tidyTimer.unref();
    ctx.effect(() => () => clearInterval(tidyTimer), "workspace-only: llm tidy");

    /**
     * T48：超时后的二次审批。**模型复用上面的插件级通用模型**（同一 `tidyBridge`
     * 与同一 `llmModel`/`llmReasoningEffort` 字段），不新建模型配置。
     *
     * 开关是 `llmSecondOpinion` ∧ 主开关 `enabled`（`secondOpinionOn`，声明在
     * 叙述注册之前）：门禁整个关掉时，二次审批没有意义（连审批都不会发生），
     * 一并失效。开关关闭时工具不进 agent 可见工具列表（下面的 `when`），且工具
     * `execute()` 第一条语句就返回（零 LLM、零写库）。
     */
    const secondOpinion: SecondOpinionService = createSecondOpinionService({
        db: () => learnService.db,
        ready: learnService.ready,
        askModel: tidyBridge.askModel,
        resolveDefaultModel: tidyBridge.resolveDefaultModel
    }, {
        enabled: secondOpinionOn,
        model: () => {
            const value = readVolatile(config.llmModel);
            return typeof value === "string" && value.length > 0 ? value : "auto";
        },
        reasoningEffort: () => {
            const value = readVolatile(config.llmReasoningEffort);
            return typeof value === "string" && value.length > 0 ? value : "default";
        }
    });
    // 工具注册（T48 / dsh 0.3.0-rc.1 适配）：「开关关闭时对 agent 完全不可见」的
    // 实现点。0.2.x 用 `ctx.tools.register(def, {when})` 的条件注册；0.3.0-rc.1 的
    // `register(tool)` 是**单参**、注册期 `when` 已移除（`tool-registry-roots` 升级
    // 条目：step-time 工具条件改为「由 provider 按 Agent 提供」），多传的第二参会被
    // 静默忽略——那会让「关闭 = 不可见」悄悄失效。因此这里改成**动态注册/撤销**：
    // 开关为真时注册、为假时撤销，设置写回后重新同步，语义不变且不需要 per-agent 钩子。
    //
    // `ctx.tools` 是注入服务（`inject` 已含 `tools`）。注册失败（极简 composition 上
    // tools 服务缺席/形状不同）必须**只**让二次审批不可用，绝不能让 apply 抛出——
    // 那会让整个门禁失效（fail-open）。因此 catch 后降级：工具不存在 == 功能不可用，
    // 门禁照旧 fail-closed。
    let disposeSecondOpinionTool: (() => void) | undefined;
    const syncSecondOpinionTool = (): void => {
        const shouldOffer = secondOpinionOn();
        if (shouldOffer && disposeSecondOpinionTool === void 0) {
            try {
                disposeSecondOpinionTool = ctx.tools.register(createSecondOpinionTool({
                    enabled: secondOpinionOn,
                    service: secondOpinion,
                    // 令牌与拒绝登记都绑会话血缘根：主会话及其子代理共享，不同主会话隔离
                    //（与 T20 白名单/档位同一作用域语义）。
                    resolveRoot: (session) => rootSessionIdOf(session as Session | undefined, resolveParent) ?? ""
                }));
            } catch (error) {
                disposeSecondOpinionTool = void 0;
                console.warn("[workspace-only] second-opinion tool registration failed; the gate is unaffected", error);
            }
            return;
        }
        if (!shouldOffer && disposeSecondOpinionTool !== void 0) {
            const dispose = disposeSecondOpinionTool;
            disposeSecondOpinionTool = void 0;
            try {
                dispose();
            } catch {
                // 已随 fiber 释放。
            }
        }
    };
    syncSecondOpinionTool();
    // 两个开关（`enabled` / `llmSecondOpinion`）都是 volatile Config 字段、运行时可切；
    // 平台每次写回都会 emit 该事件，第二参是 revision 数字。本插件自己也用同一事件
    // 广播 ask/askDone 载荷（第二参是对象），因此按参数形状区分，不两次触发。
    ctx.on("settings/document-updated", (ns, revision) => {
        if (ns === "workspace-only" && typeof revision === "number") syncSecondOpinionTool();
    });
    ctx.effect(() => () => {
        const dispose = disposeSecondOpinionTool;
        disposeSecondOpinionTool = void 0;
        if (dispose === void 0) return;
        try {
            dispose();
        } catch {
            // 已随 fiber 释放。
        }
    }, "workspace-only: second-opinion tool lifetime");

    // 语法层预热（T35）：tree-sitter wasm 异步加载，就绪前扫描自动走词法
    // 回落；失败永久回落（保守方向），这里只负责尽早热身。
    void initSyntaxParsers();

    const askFlow = createAskFlow({
        timeoutMs,
        allowAlways,
        allowPattern,
        fastDenyMs: () => {
            const value = readVolatile(config.fastDenyMs);
            return typeof value === "number" ? value : void 0;
        },
        // 任务 T2：新白名单条目批量放行匹配的待决 ask。
        // 任务 T20：回调携带待决项的会话对象，会话级条目只在自己的主会话
        //（血缘根）下匹配；批量放行同样按血缘根跨子代理匹配（白名单是共享的）。
        isAlwaysAllowed: (path, session) => alwaysAllows(path, session),
        resolveRoot: (sessionId) => rootSessionIdOf(resolveSession(ctx, sessionId) ?? sessionId, resolveParent),
        // 任务 T12：敏感 pattern 已持久化的排队 ask 不弹卡片直接结算
        // （pattern 维度，绝不是目录）。
        isPatternAllowed: (pattern) => stringList(config.sensitiveAlways, []).includes(pattern),
        // 任务 T12：在每个已连接客户端上撤掉已结算 ask 的卡片 —— 与 ask 载荷走
        // 同一条白名单通知通道。
        notify: (payload) => {
            try {
                ctx.emit("settings/document-updated", "workspace-only", payload);
            } catch {
                // 通知丢了最多留下一张过期卡片，下次点击会关掉它。
            }
        }
    });

    // 门禁：工作区外的文件访问在任何模式下都要询问用户。
    // 检查顺序：官方升级弹窗有保证的调用跳过（任务 T1 —— 任何更弱的情形都走本门禁），
    // 然后 deny 规则（优先级最高），然后会话档位（任务 D），然后主开关，然后
    // always 白名单，然后三键提问及其系统对话框回退。
    ctx.on("tools/pre-execute", async (exec, next) => {
        const gateStartedAt = Date.now();
        const args = exec.arguments ?? {};
        const session = exec.agent?.session;
        const root = workspaceRootOf(ctx, session);
        if (root === void 0) return next();
        // 任务 T8：精确 8 工具表之外的工具仅当 `scanAllTools` 启用时才做保守扫描
        // （且未被显式忽略）。
        const genericScan = readVolatile(config.scanAllTools) === true && !isPreciselyScanned(exec.name) && !stringList(config.scanIgnoreTools, []).includes(exec.name);
        const entries = genericScan ? genericTargets(exec, root) : scanTargets(exec, root);
        const accessKind = toolAccessKind(exec.name);
        const recheckRealpath = readVolatile(config.realpathCheck) === true;
        // 任务 T5：deny 规则压过一切 —— 升权跳过、会话旁路、主开关、白名单、
        // 平台临时目录豁免。不弹任何提问。
        const denied = entries.map((entry) => denyMatch(entry.path, denyList())).find((rule) => rule !== void 0);
        if (denied !== void 0) return {kind: "deny", reason: `[workspace-only] denied by deny rule: \`${denied}\``, info: {name: exec.name, code: "workspace-only/deny-rule"}};
        // 任务 T1：仅当官方升级弹窗有保证时才跳过。重复请求（`sandbox_permissions`
        // 与当前模式相等）在上游是零弹窗放行，因此这里绝不能跳过。
        if (isGuaranteedEscalationPrompt(ctx, session, args)) return next();
        // 任务 D：会话档位在开放轮次内重新落盘。档位只过滤工作区外维度：
        // `outside-write`（完全放开）放行所有工作区外读写，`outside-read`（工作区外只读）
        // 放行纯读取工具的工作区外读。敏感文件询问（任务 T4）在所有档位都会触发 ——
        // 两个维度正交（上面的 deny 规则压过它们全部）。
        ensureScopePersisted(session, resolveParent);
        const scope = sessionScope(session, resolveParent);
        if (!isEnabled()) return next();
        const outsideReadsPass = scope === SCOPE.outsideWrite || (scope === SCOPE.outsideRead && accessKind === "read");
        // skill 资源只对读取类工具有意义；先看有没有越界候选（或需要 realpath 复核），
        // 避免工作区内普通读取也去触发 skill 发现。查询失败时为空列表，回到原询问流程。
        const skillDirs = accessKind === "read" && exec.agent !== undefined
            && (recheckRealpath || entries.some((entry) => entry.outside === true))
            ? await localSkillResourceDirs(exec.agent, root)
            : [];
        // 两个正交维度合并为一次提问（任务 T4）：工作区外引用 —— 白名单维度 ——
        // 以及敏感文件名（工作区内也要询问）。平台临时草稿目录对两者都豁免
        // （DSH 自己的溢出/工作目录）。
        // 任务 T11：`realpathCheck` 开启时，词法"内部"命中经 realpath 复核 ——
        // 工作区内真实目标逃逸出去的符号链接翻转为外部，与其他外部引用一样被询问
        // （白名单/deny 匹配仍保持词法）。
        const outside: PathEntry[] = [];
        const sensitive: Array<PathEntry & SensitiveHit> = [];
        const sensitiveSeen = new Set<string>();
        const sensitiveConfig = sensitiveConfigOf();
        for (const entry of entries) {
            if (isPlatformTempTarget(entry.path)) continue;
            const escaped = entry.outside === true || (recheckRealpath && escapesViaRealpath(entry.path, root));
            // 无感学习豁免（形态签名级）：只压掉误报形态的 outside 询问，
            // deny（更早）与敏感（下方）判定不受影响。
            // 方向锁：abs-path 形态/硬路径特征不可学、不豁免（isLearnable）。
            const learnedExempt = entry.shapeSig !== void 0 && isLearnable(entry.shapeSig, entry.path) && learnService.isExempt(entry.shapeSig);
            // 只读内置资源（附件、当前可用 skill 的本地 resourceBase）：仅读取类
            // 工具可命中；写入/编辑/shell 仍按原规则询问。deny 与敏感判定不受影响。
            const readOnlyBuiltin = accessKind === "read" && builtinReadOnlyAllows(exec.name, entry.path, skillDirs);
            if (escaped && !outsideReadsPass && !alwaysAllows(entry.path, session) && !learnedExempt && !readOnlyBuiltin) {
                // T47：realpath 复核是独立判定分支，`rule` 必须跟着改 —— 否则一行
                // 记录会把"词法看着在工作区内、实际经符号链接逃逸"记成 `outside-absolute`。
                outside.push(entry.outside === true ? entry : {
                    ...entry,
                    outside: true,
                    rule: PATH_RULE.symlink,
                    reason: `${entry.what ?? "path"} resolves outside the workspace through a symlink: \`${entry.path}\``
                });
            }
            const match = sensitiveMatch(entry.path, sensitiveConfig);
            if (match !== void 0 && !sensitiveSeen.has(entry.path)) {
                sensitiveSeen.add(entry.path);
                sensitive.push({...entry, ...match});
            }
        }
        if (outside.length === 0 && sensitive.length === 0) return next();
        const reason = [...outside.slice(0, 1), ...sensitive.slice(0, 1)].map((entry) => entry.reason).join("；");
        if (exec.agent === void 0) return {kind: "deny", reason: `[workspace-only] ${reason}`, info: {name: exec.name, code: "workspace-only/no-agent"}};
        // T48：一次性放行令牌（超时拒绝后经模型复核通过）。
        //
        // 语义严格等于"用户在卡片上点了仅此一次"：只放行**这一次**同一调用
        // （工具名 + 参数指纹 + 会话血缘根三重绑定，消费即失效），不写白名单、
        // 不写 pattern、不进学习样本。敏感目标**永不**消费令牌（模型无权代用户
        // 确认敏感文件），命中敏感时令牌留着继续有效，等真正的非敏感重试。
        //
        // 必须在按目标分组之前判定：令牌放行是整次调用的裁决，逐目标弹窗不适用。
        if (secondOpinionOn() && sensitive.length === 0) {
            const tokenRoot = rootSessionIdOf(session, resolveParent) ?? session?.id ?? "";
            if (tokenRoot !== "" && secondOpinion.consume({
                rootId: tokenRoot,
                tool: exec.name,
                fingerprint: stableArgsFingerprint(args),
                sensitiveHit: false
            })) {
                try {
                    // 审计照记（一行 `llm-approved`，channel 区分于用户表态），
                    // 但**不**调 learnService.record/recordPolicy —— 模型代批不是
                    // 用户表态，回流训练等于让模型给自己发正样本（自我强化）。
                    learnService.recordApproval({
                        at: gateStartedAt,
                        tool: exec.name,
                        command: typeof args.command === "string" ? args.command : "",
                        commandName: outside.map((entry) => (entry.shapeSig ?? "").split("|")[1] ?? "").find((name) => name !== "") ?? (typeof args.command === "string" ? commandNameOf(args.command) : ""),
                        dir: directoryOf(outside[0]?.path ?? sensitive[0]?.path ?? ""),
                        reason,
                        targets: JSON.stringify([...outside, ...sensitive].map((entry) => entry.path).slice(0, 16)),
                        sensitive: false,
                        verdict: "llm-approved",
                        channel: CHANNEL.llmSecondOpinion,
                        ms: Date.now() - gateStartedAt,
                        sessionId: session?.id ?? "",
                        token: outside[0]?.path ?? "",
                        shapeSig: outside[0]?.shapeSig ?? "",
                        hitReason: "outside",
                        hitRule: outside[0]?.rule ?? "",
                        scanSource: outside[0]?.scanSource ?? "",
                        gateLayers: buildGateLayers({
                            scope,
                            enabled: true,
                            genericScan,
                            realpathCheck: recheckRealpath,
                            whitelisted: false,
                            outsideReadsPass,
                            learnedExempt: false,
                            autoApprove: false,
                            sensitive: false,
                            autoApproveSensitive: readVolatile(config.autoApproveSensitive) === true
                        }),
                        toolArgs: sanitizeArgsForAudit(args),
                        root,
                        dialect: typeof args.command === "string" ? (exec.name === "pwsh" ? "pwsh" : exec.name === "bash" ? "bash" : "") : "",
                        envSnapshot: buildEnvSnapshot({
                            config: {
                                scanAllTools: readVolatile(config.scanAllTools) === true,
                                realpathCheck: recheckRealpath,
                                learnFromDecisions: readVolatile(config.learnFromDecisions) === true,
                                autoApproveFromHistory: readVolatile(config.autoApproveFromHistory) === true,
                                autoApproveSensitive: readVolatile(config.autoApproveSensitive) === true,
                                llmSecondOpinion: true
                            }
                        }),
                        denyCause: "",
                        code: ""
                    });
                } catch (error) {
                    console.warn("[workspace-only] second-opinion audit failed (gate unaffected)", error);
                }
                return next();
            }
        }
        // 逐目标审批（每个命中目标独立卡片、独立裁决）：按目标（path）分组 ——
        // 同一路径的多个命中条目（candidates 双面/词级+INTERIOR 重复）共享一次裁决。
        // 任一目标拒绝/超时 → 整个调用 fail-closed 拒绝（命令是原子的，放行一半
        // 照样访问被拒目标）；全部放行才执行。「总是允许该目录」由 ask 队列的
        // 出队白名单重查批量承接（T2）。
        const groups = new Map<string, Array<PathEntry & Partial<SensitiveHit>>>();
        for (const entry of [...outside, ...sensitive] as Array<PathEntry & Partial<SensitiveHit>>) {
            const list = groups.get(entry.path);
            if (list === void 0) groups.set(entry.path, [entry]);
            else list.push(entry);
        }
        // T39 L2 辅助：目标的命令名取 shapeSig 第 2 段（与 hit 记账同口径；
        // 无 shapeSig 的条目组回退空串=K3/K4 层）。
        const commandNameOfGroup = (group: Array<PathEntry & Partial<SensitiveHit>>): string =>
            group.map((entry) => (entry.shapeSig ?? "").split("|")[1] ?? "").find((name) => name !== "") ?? "";
        const hitsOf = (group: Array<PathEntry & Partial<SensitiveHit>>): LearnHitInput[] => group
            .filter((entry) => entry.shapeSig !== void 0)
            .map((entry) => {
                const parts = (entry.shapeSig ?? "").split("|");
                return {
                    tool: exec.name,
                    command: typeof args.command === "string" ? args.command : "",
                    token: entry.path,
                    shapeSig: entry.shapeSig ?? "",
                    commandName: parts[1] ?? "",
                    role: parts[2] ?? "",
                    shape: parts[3] === void 0 || parts[3] === "plain" ? null : parts[3],
                    hitReason: entry.outside === true ? "outside" : "sensitive",
                    isFocus: true,
                    sessionId: session?.id ?? ""
                };
            });
        for (const [path, group] of groups) {
            const entrySensitive = group.some((entry) => entry.pattern !== void 0);
            const entryReason = group[0]?.reason ?? reason;
            const patterns = [...new Set(group.flatMap((entry) => entry.pattern !== void 0 ? [entry.pattern] : []))];
            // T39 L2：审批意图自动通过（deny 规则更早已拒、白名单语义不进此层）。
            // 敏感目标默认永不自动通过（autoApproveSensitive=true 由用户自担）。
            // fail-closed：开关关/db 不可用/置信不足 → 照旧弹窗，门禁正确性
            // 从不依赖本层。
            const policyInput: PolicyInput = {
                tool: exec.name,
                commandName: commandNameOfGroup(group),
                dir: directoryOf(path)
            };
            const sensitivePass = !entrySensitive || readVolatile(config.autoApproveSensitive) === true;
            const autoApproved = sensitivePass && learnService.shouldAutoApprove(policyInput);
            // T47：本目标的分支词汇与解析数据源（取组内首个带标注的条目 ——
            // 同组共享一次裁决，分支信息必须与卡片上的 reason 同源）。
            // `hitRule` 必须与 `hitReason` **同一维度**：敏感命中记 `sensitive-name`，
            // 否则取 outside 那一支的真实分支词汇 —— 混着记会让一行数据自相矛盾。
            const auditRule = entrySensitive
                ? PATH_RULE.sensitive
                : group.map((entry) => entry.rule ?? "").find((rule) => rule !== "") ?? "";
            const auditSource = group.map((entry) => entry.scanSource ?? "").find((source) => source !== "") ?? (genericScan ? "generic" : "");
            // T47：审计列在本目标裁决**之前**算好（auto-approved 与弹窗两条路径
            // 共用同一份输入快照），且每个字段独立兜底 —— 审计是附带产物，
            // 任何构造异常都不许影响门禁。
            const auditArgs = sanitizeArgsForAudit(args);
            const auditRoot = root;
            const auditDialect = typeof args.command === "string" ? (exec.name === "pwsh" ? "pwsh" : exec.name === "bash" ? "bash" : "") : "";
            const auditGateLayers = buildGateLayers({
                scope,
                enabled: true,
                genericScan,
                realpathCheck: recheckRealpath,
                whitelisted: alwaysAllows(path, session),
                outsideReadsPass,
                learnedExempt: group.some((entry) => entry.shapeSig !== void 0 && isLearnable(entry.shapeSig, entry.path) && learnService.isExempt(entry.shapeSig)),
                autoApprove: autoApproved,
                sensitive: entrySensitive,
                autoApproveSensitive: readVolatile(config.autoApproveSensitive) === true
            });
            const auditEnv = buildEnvSnapshot({
                config: {
                    scanAllTools: readVolatile(config.scanAllTools) === true,
                    realpathCheck: recheckRealpath,
                    learnFromDecisions: readVolatile(config.learnFromDecisions) === true,
                    autoApproveFromHistory: readVolatile(config.autoApproveFromHistory) === true,
                    autoApproveSensitive: readVolatile(config.autoApproveSensitive) === true
                }
            });
            if (autoApproved) {
                try {
                    // 审计照记（hit_events 事件 + approval_events verdict=
                    // 'auto-approved'），但绝不进训练样本（防自我强化；
                    // learnService 内部双拦）。
                    learnService.record(hitsOf(group), "auto-approved");
                    learnService.recordApproval({
                        at: gateStartedAt,
                        tool: exec.name,
                        command: typeof args.command === "string" ? args.command : "",
                        commandName: policyInput.commandName,
                        dir: directoryOf(path),
                        reason: entryReason,
                        targets: JSON.stringify([path]),
                        sensitive: entrySensitive,
                        verdict: "auto-approved",
                        channel: "auto",
                        ms: Date.now() - gateStartedAt,
                        sessionId: session?.id ?? "",
                        token: path,
                        shapeSig: group[0]?.shapeSig ?? "",
                        hitReason: entrySensitive ? "sensitive" : "outside",
                        hitRule: auditRule,
                        scanSource: auditSource,
                        gateLayers: auditGateLayers,
                        toolArgs: auditArgs,
                        root: auditRoot,
                        dialect: auditDialect,
                        envSnapshot: auditEnv,
                        denyCause: "",
                        code: ""
                    });
                } catch (error) {
                    console.warn("[workspace-only] learn record failed (gate unaffected)", error);
                }
                continue;
            }
            noteRecent(directoryOf(path), exec.name);
            const verdict = await askFlow.askOutside({
                ctx,
                agent: exec.agent,
                session,
                exec,
                reason: entryReason,
                dir: directoryOf(path),
                // 批量放行（T2）的目标始终是工作区外集合：目录白名单绝不能放行敏感 ask（D5）。
                targets: group.some((entry) => entry.outside === true) ? [path] : [],
                grantKinds: [...group.some((entry) => entry.outside === true) ? ["dir"] : [], ...entrySensitive ? ["pattern"] : []],
                patterns,
                sensitive: entrySensitive,
                signal: exec.signal
            });
            // 无感学习记账（逐目标）：该目标的全部命中条目共享这次裁决、按签名
            // 归纳（放行 ≥ 阈值且用户拒绝为 0 → 自动豁免；用户拒绝即回撤）。
            // 只记真实询问过的判决 —— 批量放行是白名单语义、不是形态判断。
            // 记账异常绝不影响裁决。
            // T36 审批事件：**弹窗即记、不论结果**（通过/拒绝/超时全记，
            // `approval_events` 表），供事后分析误报与审批行为。
            if (verdict.channel !== CHANNEL.alwaysBatch) {
                try {
                    const verdictKey = verdict.choice === CHOICE.deny ? verdict.denyCause ?? "user-denied" : verdict.choice;
                    learnService.record(hitsOf(group), verdictKey);
                    // T39 L2 记账：审批意图分层统计（auto-approved 与超时类
                    // 不进样本、user-deny 即回撤，见 learn.ts 的 recordPolicy）。
                    learnService.recordPolicy(policyInput, verdictKey);
                    // T47：拒绝时的 cause/code 与 agent 看到的完全同源（`denyCause`
                    // 优先、回退 user-denied），放行时两者为空串 —— 只看一行记录
                    // 就能分辨"用户拒"与"超时/无渠道"，无需会话日志。
                    const auditCause = verdict.choice === CHOICE.deny ? verdict.denyCause ?? "user-denied" : "";
                    learnService.recordApproval({
                        at: gateStartedAt,
                        tool: exec.name,
                        command: typeof args.command === "string" ? args.command : "",
                        commandName: policyInput.commandName,
                        dir: directoryOf(path),
                        reason: entryReason,
                        targets: JSON.stringify([path]),
                        sensitive: entrySensitive,
                        verdict: verdictKey,
                        channel: verdict.channel,
                        ms: Date.now() - gateStartedAt,
                        sessionId: session?.id ?? "",
                        token: path,
                        shapeSig: group[0]?.shapeSig ?? "",
                        hitReason: entrySensitive ? "sensitive" : "outside",
                        hitRule: auditRule,
                        scanSource: auditSource,
                        gateLayers: auditGateLayers,
                        toolArgs: auditArgs,
                        root: auditRoot,
                        dialect: auditDialect,
                        envSnapshot: auditEnv,
                        denyCause: auditCause,
                        code: auditCause === "" ? "" : `workspace-only/${auditCause}`
                    });
                } catch (error) {
                    console.warn("[workspace-only] learn record failed (gate unaffected)", error);
                }
            }
            // "仅此一次"与"总是允许该目录"都放行该目标
            // （后者已经把白名单条目持久化了）。
            if (verdict.choice === CHOICE.once || verdict.choice === CHOICE.always) continue;
            // deny 细分（agent 契约，AGENTS.md「deny 原因词汇」条目）：用户意志
            //（user-denied/user-rejected，勿重试）与超时/无应答（timeout/
            // no-channel/cancelled，fail-closed、可提醒用户后重试）用稳定词汇区分，
            // `info.code` 同构（`workspace-only/<cause>`）。
            const cause = verdict.denyCause ?? "user-denied";
            const denyText = cause === "user-rejected" ? "the user rejected this call"
                : cause === "timeout" ? "approval timed out (fail-closed); the user did not respond — ask the user before retrying"
                    : cause === "no-channel" ? "no approval channel is available (fail-closed)"
                        : cause === "cancelled" ? "the call was cancelled before approval"
                            : "the user denied this call";
            // T48：拒绝登记的维护（只对 agent 调用的超时拒绝发放二次审批资格）。
            //
            // 两个方向都要写，方向锁在这里落地：
            // - `timeout` 且非敏感 → **登记**，agent 拿到 workspace-only/timeout 后
            //   可以调 `workspace_only_second_opinion` 请求复核；
            // - 用户明确拒绝（user-denied/user-rejected）→ **清除**同指纹的旧登记。
            //   否则"先超时登记、用户随后在迟到卡片上点了拒绝"会留下一条仍可被
            //   模型翻案的超时登记 —— 那等于用模型覆盖用户意志，方向锁失效。
            try {
                const registerRoot = rootSessionIdOf(session, resolveParent) ?? session?.id ?? "";
                const fingerprint = stableArgsFingerprint(args);
                // 只要本次调用**含任一敏感目标**就不登记：敏感面必须用户本人确认，
                // 不能因为另一个非敏感目标超时就把整次调用交给模型复核。
                const callSensitive = sensitive.length > 0 || entrySensitive;
                if (registerRoot !== "" && fingerprint !== "") {
                    if (cause === DENY_CAUSE.timeout && !callSensitive) {
                        secondOpinion.remember({
                            rootId: registerRoot,
                            sessionId: session?.id ?? "",
                            tool: exec.name,
                            args,
                            reason: entryReason,
                            targets: [path],
                            sensitive: false,
                            denyCause: cause,
                            denyCode: `workspace-only/${cause}`
                        });
                    } else if (cause === DENY_CAUSE.userDenied || cause === DENY_CAUSE.userRejected) {
                        secondOpinion.forget({rootId: registerRoot, tool: exec.name, fingerprint});
                    }
                }
            } catch (error) {
                // 登记失败只影响"能否二次审批"，绝不影响门禁本身的拒绝方向。
                console.warn("[workspace-only] second-opinion registration failed (gate unaffected)", error);
            }
            return {kind: "deny", reason: `[workspace-only] ${entryReason} — ${denyText}`, info: {name: exec.name, code: `workspace-only/${cause}`}};
        }
        return next();
    });

    /**
     * 跨窗口同步（档位）：把「某个血缘根的新档位」推给全部已连接客户端。
     *
     * 走与 ask/askDone **同一条**已放行的转发事件（`settings/document-updated`，
     * `ask.ts` 的 notify 与 `index.tsx` 的订阅都在用它），不新增通道、不新增
     * Remote 端点、不动 wire 契约（`remote-service.ts` 的 `REMOTE_WIRES` 不变）。
     * 档位写的是 `plugin:` 记录而不是 Config，所以平台的 namespace 失效事件
     * 不会因为这次修改而到达——必须显式广播，否则其它窗口停留在旧档位。
     *
     * 广播失败只影响其它窗口的即时刷新（各自下一次 `load()` 仍会拉到正确值），
     * 绝不影响已落地的档位本身。
     */
    const emitScopeChanged = (rootId: string, scope: Scope): void => {
        try {
            ctx.emit("settings/document-updated", "workspace-only", {
                scopeChanged: {rootId, scope}
            });
        } catch {
            // 通知丢了最多让其它窗口晚一步刷新。
        }
    };

    /**
     * 跨窗口同步（白名单）：会话级/全局条目增删后让其它窗口的白名单视图刷新。
     * 与档位广播同一通道、同一失败方向。
     */
    const emitListsChanged = (): void => {
        try {
            ctx.emit("settings/document-updated", "workspace-only", {listsChanged: true});
        } catch {
            // 同上。
        }
    };

    // 面向客户端的管理表面（任务 B 与 D）：白名单条目、最近 ask，以及按会话的旁路开关。
    createRemoteService(ctx, {
        snapshot(sessionId) {
            const sessions = liveSessions(ctx).map((session) => ({
                id: session.id,
                // T20：血缘根（主会话）id——客户端白名单视图按它过滤会话级条目，
                // 子代理会话与主会话共享同一批条目。
                rootId: rootSessionIdOf(session, resolveParent),
                // 当前工作区根（`workspace-root/change` 之后的实际目录），与门禁边界同口径。
                cwd: workspaceRootOf(ctx, session) ?? "",
                scope: sessionScope(session, resolveParent)
            }));
            return {
                enabled: isEnabled(),
                // T25：Config 条目 + 全部会话白名单文件条目（按 key 去重）。
                always: mergedAlwaysList(),
                // 为这台机器解析好的内置默认全局白名单（仅供显示：设置行以只读展示；
                // 授权与移除只动 `always`）。按会话的 office-kit 目录不在全局快照里展示，
                // 它由门禁与上下文叙述按当前会话血缘根单独匹配。
                builtinAlways: builtinAlwaysDirs(),
                deny: denyList(),
                recent: recentAsks.slice(),
                renamePresetLabel: config.renamePresetLabel === true,
                dialogTimeoutMs: timeoutMs(),
                // 学习层归纳产物（管理面展示与撤销）。
                learnedFeatures: learnService.features(),
                // 优先用 Session 对象：继承需要 header 来走父链；裸 id 只降级到实时值。
                scope: sessionScope(resolveSession(ctx, sessionId) ?? sessionId, resolveParent),
                sessions
            };
        },
        setScope(sessionId, scope) {
            // 档位的作用域是血缘根（`session-state.ts` 的 `scopeKeyOf`）：主代理
            // 窗口与任一子代理窗口改的是同一条记录、同一个实时值。`session` 优先
            // 用 Session 对象（血缘行走要 header）；解析不到时裸 id 只影响实时值，
            // 绝不写到别的会话上。
            const session = resolveSession(ctx, sessionId);
            const applied = setSessionScope(session ?? sessionId, scope, resolveParent);
            const rootId = session === void 0 ? (scopeKeyOf(sessionId, resolveParent) ?? sessionId) : (scopeKeyOf(session, resolveParent) ?? session.id);
            // 跨窗口同步：广播走与 ask/askDone 同一条已放行的转发事件
            //（`settings/document-updated`），所有已连接客户端据此刷新档位，
            // 而不是只有发起修改的那个窗口自己 `refreshRemote()`。
            emitScopeChanged(rootId, applied);
            return {scope: applied, rootId};
        },
        addAlways: (dir, sessionId) => {
            // 会话级授权（ask 卡片、会话页）：条目绑授权会话的血缘根，写进会话
            // 白名单文件（T25）。**解析不到会话时降级为全局条目（写 Config）**——
            // 绝不回落到「第一个活跃会话」：那会把授权写进另一个主会话的
            // whitelist（既不放行当前会话、又放宽了无关会话）。
            const session = resolveSession(ctx, sessionId);
            return allowAlways(dir, session).then((where) => {
                emitListsChanged();
                return {always: mergedAlwaysList(), scope: where};
            });
        },
        // 全局授权（设置页）：纯字符串条目，写 Config，处处生效。
        addGlobalAlways: (dir) => allowAlways(dir).then(() => {
            emitListsChanged();
            return {always: mergedAlwaysList()};
        }),
        removeAlways: (entry) => removeAlways(entry).then(() => {
            emitListsChanged();
            return {always: mergedAlwaysList()};
        }),
        addDeny: (entry) => addDeny(entry).then(() => ({deny: denyList()})),
        removeDeny: (entry) => removeDeny(entry).then(() => ({deny: denyList()})),
        learnedFeatures: () => ({features: learnService.features()}),
        removeLearnedFeature: (shape) => ({removed: learnService.removeFeature(String(shape))}),
        searchLearned: (query, limit) => ({
            events: learnService.search(String(query), typeof limit === "number" && Number.isFinite(limit) ? limit : 50)
        }),
        searchApprovals: (query, limit) => ({
            events: learnService.db.searchApprovals(String(query), typeof limit === "number" && Number.isFinite(limit) ? limit : 50)
        }),
        // T39：设置页「重置学习数据」——清空六表重新开始学习。
        resetLearnData: () => learnService.resetLearnData().then((reset) => ({reset})),
        learnedPolicies: () => ({policies: learnService.db.policies()}),
        removeLearnedPolicy: (featureKey) => ({removed: learnService.removePolicy(String(featureKey))}),
        // T39：设置页「立即整理」——异步跑一轮 LLM 整理并返回摘要。
        runLlmTidy: () => tidyService.run(),
        llmTidyRuns: (limit) => ({
            runs: learnService.db.tidyRuns(typeof limit === "number" && Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 20)
        }),
        // T45：组规则可见面（整理产物此前完全不可见，用户只能翻 sqlite）。
        llmGroupRules: () => ({rules: learnService.db.groupRules()}),
        removeLlmGroupRule: (id) => ({
            removed: learnService.db.removeGroupRule(String(id)),
            rules: learnService.db.groupRules()
        }),
        // T48：二次审批审计（每次 agent 调用一行：提示词原文、模型返回、判定、耗时、异常）。
        // 只读、只给开发者定位误判；不参与任何判定。
        secondOpinionEvents: (limit) => ({
            events: learnService.db.secondOpinionEvents(typeof limit === "number" && Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 50)
        }),
        clearRecent() {
            recentAsks.length = 0;
            return {recent: []};
        },
        // 任务 B 的 composer 面板：presence 握手与决策。
        announce: (requestId) => askFlow.announce(requestId),
        decide: (requestId, choice) => askFlow.decide(requestId, choice),
        pendingList: () => askFlow.pendingList()
    });

    // T30：输入框命令 `/wo-allow <dir>` —— 把目录加入本会话白名单（与卡片
    // 「总是允许该目录」同一条写入路径：绑会话血缘根、T25 文件持久化）。走
    // 平台命令面（`commands` 服务）：注册后自动进 slash 菜单，生命周期
    // `command/run`/`command/done` 由平台记录（不是裸自定义事件）。fail-closed：
    // 参数解析失败或写回失败都返回 error，绝不静默放行；deny 与敏感文件
    // 规则不因白名单放宽。
    ctx.commands.register({
        name: "wo-allow",
        description: "把目录加入本会话白名单（仅本会话及其子代理生效，访问时不再询问）",
        input: {hint: "<目录绝对路径>"},
        handler: async (invocation) => {
            const parsed = parseAllowDirInput(invocation.rawInput);
            if (parsed.ok !== true) {
                return parsed.reason === "empty"
                    ? {kind: "error", text: "用法：/wo-allow <目录绝对路径>（支持 ~、%USERPROFILE% 等家目录写法）"}
                    : {kind: "error", text: `仅接受绝对路径（家目录写法需可解析）：${invocation.rawInput.trim()}`};
            }
            try {
                const scope = await allowAlways(parsed.dir, invocation.agent.session);
                return {
                    kind: "success",
                    text: scope === "session"
                        ? `已加入本会话白名单（本会话及其子代理生效）：${parsed.dir}`
                        : `会话不可解析，已降级加入全局白名单（处处生效）：${parsed.dir}`
                };
            } catch (error) {
                return {kind: "error", text: `加入白名单失败（该目录访问仍会询问）：${error instanceof Error ? error.message : String(error)}`};
            }
        }
    });

    // T25：启动时把 Config 残留的会话级条目迁往会话白名单文件
    //（fire-and-forget；失败下次启动重试，读取路径在迁移完成前合并两边）。
    void migrateSessionWhitelist().catch((error) => {
        console.warn("[workspace-only] session whitelist migration failed", error);
    });

    // T31：孤儿会话白名单目录清理——启动时清一次，之后每 24h 一轮。
    // 定时器 unref（不挂住宿主事件循环），随插件 fiber 释放。
    void pruneOrphanWhitelist(ctx);
    const pruneTimer = setInterval(() => { void pruneOrphanWhitelist(ctx); }, PRUNE_INTERVAL_MS);
    (pruneTimer as {unref?: () => void}).unref?.();
    ctx.effect(() => () => clearInterval(pruneTimer), "workspace-only: orphan whitelist prune timer");
}

/** 本宿主的全部活跃会话，防御性写法（sessions 服务可能缺席）。 */
function liveSessions(ctx: Context): Session[] {
    try {
        // sessions 是注入服务，类型在未钉进 devDeps 的包里，按最小形状收窄。
        const sessions = ctx.get("sessions") as {list?: () => unknown} | undefined;
        const list = typeof sessions?.list === "function" ? sessions.list() : [];
        return Array.isArray(list) ? (list as Session[]) : [];
    } catch {
        return [];
    }
}

/** 经 sessions 服务按 id 解析活跃 Session，若已组合进上下文。 */
function resolveSession(ctx: Context, sessionId: string | undefined): Session | undefined {
    if (typeof sessionId !== "string" || sessionId === "") return void 0;
    try {
        // sessions 是注入服务，类型在未钉进 devDeps 的包里，按最小形状收窄。
        const sessions = ctx.get("sessions") as {get?: (id: string) => unknown} | undefined;
        const session = typeof sessions?.get === "function" ? sessions.get(sessionId) : void 0;
        return session as Session | undefined;
    } catch {
        return void 0;
    }
}

/**
 * T31：清一轮孤儿会话白名单目录。`sessionQuery` 缺席或 `listSessions()`
 * 失败时整轮跳过（fail-safe：宁可留垃圾，绝不拿空集合误删）。
 */
async function pruneOrphanWhitelist(ctx: Context): Promise<void> {
    let headers: {id?: unknown; parentSession?: unknown}[];
    try {
        // sessionQuery 是注入服务，类型在未钉进 devDeps 的包里，按最小形状收窄。
        const query = ctx.get("sessionQuery") as {listSessions?: (signal?: AbortSignal) => Promise<unknown>} | undefined;
        if (typeof query?.listSessions !== "function") return;
        const listed = await query.listSessions();
        headers = Array.isArray(listed)
            ? listed.map((record) => (record as {header?: {id?: unknown; parentSession?: unknown}}).header ?? {})
            : [];
    } catch (error) {
        console.warn("[workspace-only] orphan whitelist prune skipped: session query failed", error);
        return;
    }
    try {
        const outcome = await pruneOrphanSessionDirs(knownSessionIds(headers));
        if (outcome.pruned.length > 0) {
            console.info(`[workspace-only] pruned ${outcome.pruned.length} orphan session whitelist dir(s): ${outcome.pruned.join(", ")}`);
        }
    } catch (error) {
        console.warn("[workspace-only] orphan whitelist prune failed", error);
    }
}
