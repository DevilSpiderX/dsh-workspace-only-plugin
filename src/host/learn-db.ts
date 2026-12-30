/**
 * 无感学习层的持久化底座：`learn.sqlite3`（`node:sqlite` 的 `DatabaseSync` +
 * **Drizzle ORM** 的 `node-sqlite` driver，查询与 schema 全部类型安全）。
 *
 * 为什么是 SQLite + Drizzle（评估结论）：学习统计是**事件级细粒度**
 * （每次命中 × 判决一行，用久了万级+），且需要模糊搜索/时间窗聚合 ——
 * 正是 SQL 的强项；Drizzle 的 `sqliteCore` schema 让表结构与查询保持
 * 类型一致，`onConflictDoUpdate` 等 upsert 语义直接可表达。
 * `node:sqlite` 是 Node 内置模块（22.13+ 无需实验 flag；dsh 宿主的
 * `session-query-sqlite`/`storage-sqlite` 同款底座）。
 *
 * 依赖形态：`drizzle-orm` 是正式运行时依赖（`dependencies`），由 vite 打进
 * `lib/` 产物（external 白名单只有 `node:` 与 `@deepseek-ai/*`）——插件安装
 * 走 git 源不跑 install，运行时依赖必须随产物分发。
 *
 * 失败方向 fail-safe：`node:sqlite`/drizzle/迁移器加载失败、迁移失败或
 * db 打不开/损坏 → 返回不可用 stub（学习不持久、门禁照常保守询问）。
 * 学习层是优化器，门禁的 fail-closed 正确性**从不**依赖它。
 *
 * schema 演进走 **Flyway 式迁移**（`@wuyuchentr/database-migration-tool`）：
 * 版本化 SQL 文件（`migrations/<timestamp>_<name>.up.sql`/`.down.sql`）+
 * `_migrations` 历史表，启动时应用 pending 迁移；破坏性约定落在迁移
 * 文件内容里（允许 DROP 重建、不做数据迁移）。
 */
import {existsSync} from "node:fs";
import {createRequire} from "node:module";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {desc, eq, like, lt, or} from "drizzle-orm";
import {drizzle} from "drizzle-orm/node-sqlite";
import {integer, sqliteTable, text} from "drizzle-orm/sqlite-core";
import {Migrator} from "@wuyuchentr/database-migration-tool";
import {uuidv7} from "./uuid.ts";

/** 一次命中 × 判决的事件行（细粒度统计的底座）。 */
export interface HitEvent {
    /** 主键：uuidv7（时间有序；AGENTS.md「数据库 id 一律 uuidv7」条目）。 */
    readonly id: string;
    readonly at: number;
    readonly tool: string;
    readonly command: string;
    readonly token: string;
    /** 归纳键（形态签名，见 `learn.ts`）。 */
    readonly shapeSig: string;
    /** token 所属命令的归一名（空串=不可知；老行为 NULL）。 */
    readonly commandName: string;
    readonly role: string;
    readonly shape: string | null;
    readonly hitReason: string;
    readonly isFocus: boolean;
    /** dsh 会话 id。 */
    readonly sessionId: string;
    /** `once`/`always`/`user-denied`/`user-rejected`/`timeout`/`no-channel`/`cancelled`。 */
    readonly verdict: string;
}

/** 归纳产物行：一个形态签名的判决统计与豁免标记。 */
export interface LearnedFeature {
    readonly shape: string;
    readonly allowCount: number;
    readonly denyCount: number;
    /** 超时/无应答类 deny 的计数（**不计学习负样本**，仅观察）。 */
    readonly timeoutCount: number;
    readonly exempt: boolean;
    readonly updatedAt: number;
}

/** 审批事件行（T36）：**每次弹窗一行**，不论最终通过与否，供事后分析。 */
export interface ApprovalEvent {
    /** 主键：uuidv7（时间有序）。 */
    readonly id: string;
    readonly at: number;
    readonly tool: string;
    readonly command: string;
    /**
     * 该命令的归一命令名（T45）：与 L2 特征键 K1 的 `command_name` **同源**
     * （取自五段形态签名第 2 段，basename + pwsh 小写）。旧实现让 LLM 整理
     * 自己从 `command` 里截首词，pwsh 脚本会截出 `$javap` / `&` / `[xml]$s`
     * 这类碎片，归纳出的组规则与真实特征键永远对不上。历史行为 NULL。
     */
    readonly commandName: string;
    readonly dir: string;
    readonly reason: string;
    /** 本次 ask 的全部命中目标（JSON 数组文本，截断存储）。 */
    readonly targets: string;
    readonly sensitive: boolean;
    /** `once`/`always`/`user-denied`/`user-rejected`/`timeout`/`no-channel`/`cancelled`。 */
    readonly verdict: string;
    readonly channel: string;
    /** 从触发到裁决的毫秒数。 */
    readonly ms: number;
    readonly sessionId: string;
    // ---------- T47 判定诊断列（旧行为空串；"一行自证误判"的底座） ----------
    /**
     * 被判定文本（扫描器 `PathEntry.path`，家目录写法已展开）。`dir` 是它
     * 归一出的**目录**，`token` 才是"判的到底是哪个词"——T46 的 `/c` 只能
     * 靠这一列看出来。
     */
    readonly token?: string | undefined;
    /** 五段形态签名 `工具|命令|角色|形态|引号`，与 `hit_events.shape_sig`、
     *  `learned_exemptions.shape` 跨表同口径（无需 join 即可对照学习结论）。 */
    readonly shapeSig?: string | undefined;
    /** `outside` / `sensitive`（与 `hit_events.hit_reason` 同词汇）。 */
    readonly hitReason?: string | undefined;
    /**
     * **稳定分支词汇**（判定落在哪个 `if`）：`outside-absolute` /
     * `outside-escape` / `outside-home` / `outside-relative` / `outside-symlink` /
     * `outside-pattern` / `outside-generic` / `sensitive-name`（词汇表见
     * `scanner.ts` 的 `PATH_RULE`）。更早的短路分支不弹窗、不记本表：
     * `deny-rule` / `no-agent` 只体现在 `code` 列（`workspace-only/deny-rule`）。
     */
    readonly hitRule?: string | undefined;
    /** 判定数据源：`ast`（tree-sitter）/ `lexical`（词法回落）/ `tool-arg` /
     *  `search-pattern` / `generic`。 */
    readonly scanSource?: string | undefined;
    /** 判定时的**前置层快照** JSON（档位/白名单/L1/L2/敏感豁免/realpath/泛化）。 */
    readonly gateLayers?: string | undefined;
    /** 净化后的工具参数 JSON（内容类键省略为 `<omitted: N chars>`，≤4096）。 */
    readonly toolArgs?: string | undefined;
    /** 会话工作区根（`session.header.cwd`）——`lexicallyWithin` 的判定基准，
     *  没有它就无法离线重算。 */
    readonly root?: string | undefined;
    /** shell 方言：`bash` / `pwsh` / 空串（非 shell 工具）。 */
    readonly dialect?: string | undefined;
    /** 环境与版本快照 JSON：插件版本、扫描器规则集、node/platform/arch、
     *  语法层状态、关键 Config 开关。 */
    readonly envSnapshot?: string | undefined;
    /** `verdict.denyCause` 原值（`user-denied`/`timeout`/…；放行时为空串）。 */
    readonly denyCause?: string | undefined;
    /** 平台侧 `info.code`（`workspace-only/<cause>`；放行时为空串）。 */
    readonly code?: string | undefined;
}

/**
 * 审批意图策略行（T39 L2）：分层特征键（`K1=tool|commandName|dir` …
 * `K4=tool`）的判决统计。自动通过判定见 `learn.ts` `decidesAutoApprove`
 * ——`deny_count>0` 是一票否决，`active=false` 即回撤。
 */
export interface LearnedPolicy {
    /** 主键：uuidv7（时间有序）。 */
    readonly id: string;
    /** 分层特征键（`\` 分隔的层键，见 `learn.ts` `policyFeatureKeys`）。 */
    readonly featureKey: string;
    /** 层号 1-4（K1-K4）。 */
    readonly layer: number;
    readonly tool: string;
    readonly commandName: string;
    readonly dir: string;
    readonly sampleCount: number;
    readonly allowCount: number;
    readonly denyCount: number;
    /** 是否仍可参与自动通过判定（用户拒绝即回撤为 false）。 */
    readonly active: boolean;
    /** `stat`（统计归纳）/ `llm`（LLM 整理产物）。 */
    readonly source: string;
    readonly updatedAt: number;
}

/**
 * LLM 归并组的匹配器（T39）：glob 风格（`*` 通配、`?` 单字符，无正则——
 * 避免 ReDoS 与意外宽匹配）；空串=该维度不限。
 */
export interface GroupMatcher {
    readonly tool: string;
    readonly command: string;
    readonly dir: string;
}

/** LLM 归并组规则行（T39）：语义等价特征的聚合证据与 deny 传染源。 */
export interface LlmGroupRule {
    readonly id: string;
    readonly matcher: GroupMatcher;
    readonly sampleCount: number;
    readonly allowCount: number;
    readonly denyCount: number;
    readonly active: boolean;
    readonly updatedAt: number;
}

/**
 * 用户主动删除的组规则（T57）：按 matcher 唯一记录，整理侧据此不再生成
 * 相同或共享真实 K1 样本的组。系统自动清理的僵尸组不写本表；只有「恢复」
 * 单条或「重置学习数据」会清除它。
 */
export interface LlmGroupRuleTombstone {
    readonly id: string;
    readonly matcher: GroupMatcher;
    readonly deletedAt: number;
}

/** LLM 整理运行审计行（T39）：每次整理一行，成败与产物俱全。 */
export interface LlmTidyRun {
    readonly id: string;
    readonly createdAt: number;
    readonly model: string;
    readonly promptDigest: string;
    readonly outputJson: string;
    /** `ok` / `failed`。 */
    readonly status: string;
    readonly appliedCount: number;
}

/**
 * 二次审批事件行（T48）：**每次 agent 调用 `workspace_only_second_opinion` 一行**
 * （开关关闭时连一行都不写）。用途是定位模型误判，所以字段刻意冗余：被审批的
 * 操作、提交给模型的原文、模型的原始返回与理由、原始拒绝原因、开关状态、耗时、
 * 异常，全部在同一行内可读，不需要 join 也不需要回放会话日志。
 */
export interface SecondOpinionEvent {
    /** 主键：uuidv7（时间有序）。 */
    readonly id: string;
    /** 调用时间（毫秒时间戳）。 */
    readonly at: number;
    /** dsh 会话 id（调用方会话）。 */
    readonly sessionId: string;
    /** 会话血缘根 id（白名单与一次性令牌的作用域）。 */
    readonly rootId: string;
    /** 被审批的工具名。 */
    readonly tool: string;
    /** 净化后的工具参数 JSON（内容类键只留长度；过期/超长写空串）。 */
    readonly toolArgs: string;
    /** 原始拒绝原因：`timeout`（唯一会进入 LLM 复核的一类）或匹配失败时的空串。 */
    readonly denyCause: string;
    /** 平台侧 `info.code`（`workspace-only/timeout` 等）。 */
    readonly denyCode: string;
    /** 卡片上的原始 reason 文本。 */
    readonly reason: string;
    /** 被审批的目标是否命中敏感文件规则（敏感面不进入二次审批）。 */
    readonly sensitive: boolean;
    /** 调用发生时功能开关的真实状态。 */
    readonly switchOn: boolean;
    /**
     * 结论码（稳定词汇，便于聚合排查）：
     * `disabled`（开关关闭，直接返回）/ `no-timeout`（没有可用的超时登记）/
     * `args-mismatch`（参数与登记不符）/ `sensitive`（敏感目标）/
     * `no-model`（没有可用模型）/ `invalid-output`（模型输出不可解析）/
     * `llm-error`（调用异常或超时）/ `approved` / `rejected`。
     */
    readonly status: string;
    /** 模型判定：`approve` / `reject`；未到模型时为空串。 */
    readonly verdict: string;
    /** 本次使用的模型（`provider::model`）。 */
    readonly model: string;
    /** 提交给模型的审批内容（system 段）。 */
    readonly promptSystem: string;
    /** 提交给模型的审批内容（user 段，含净化参数与拒绝原因）。 */
    readonly promptUser: string;
    /** 提示词摘要（sha256 前 32 位，便于跨行比对同一输入）。 */
    readonly promptDigest: string;
    /** 模型原始返回文本。 */
    readonly output: string;
    /** 模型给出的理由（解析后的 `reason` 字段）。 */
    readonly reasoning: string;
    /** 通过时发放的一次性放行令牌 id（未通过为空串）。 */
    readonly tokenId: string;
    /** 从调用到落库的毫秒数。 */
    readonly ms: number;
    /** 异常摘要（正常路径为空串）。 */
    readonly error: string;
}

/** 事件表（Drizzle schema，列名与 DDL 一一对应；id 主键 = uuidv7）。 */
const hitEvents = sqliteTable("hit_events", {
    id: text("id").primaryKey(),
    at: integer("at").notNull(),
    tool: text("tool").notNull(),
    command: text("command"),
    token: text("token").notNull(),
    shapeSig: text("shape_sig").notNull(),
    commandName: text("command_name"),
    role: text("role").notNull(),
    shape: text("shape"),
    hitReason: text("hit_reason").notNull(),
    isFocus: integer("is_focus").notNull(),
    sessionId: text("session_id"),
    verdict: text("verdict").notNull()
});

/** 归纳表（Drizzle schema；id 主键 = uuidv7，shape 是 upsert 的业务唯一键）。 */
const learnedExemptions = sqliteTable("learned_exemptions", {
    id: text("id").primaryKey(),
    shape: text("shape").notNull().unique(),
    allowCount: integer("allow_count").notNull().default(0),
    denyCount: integer("deny_count").notNull().default(0),
    timeoutCount: integer("timeout_count").notNull().default(0),
    exempt: integer("exempt").notNull().default(0),
    updatedAt: integer("updated_at").notNull()
});

/** 审批事件表（Drizzle schema，T36：弹窗即记、不论结果；id 主键 = uuidv7）。 */
const approvalEvents = sqliteTable("approval_events", {
    id: text("id").primaryKey(),
    at: integer("at").notNull(),
    tool: text("tool").notNull(),
    command: text("command"),
    commandName: text("command_name"),
    dir: text("dir").notNull(),
    reason: text("reason"),
    targets: text("targets"),
    sensitive: integer("sensitive").notNull().default(0),
    verdict: text("verdict").notNull(),
    channel: text("channel").notNull(),
    ms: integer("ms").notNull(),
    sessionId: text("session_id"),
    // T47 判定诊断列（全部可空：老行为 NULL = 合法历史，读取侧 `?? ""`）。
    token: text("token"),
    shapeSig: text("shape_sig"),
    hitReason: text("hit_reason"),
    hitRule: text("hit_rule"),
    scanSource: text("scan_source"),
    gateLayers: text("gate_layers"),
    toolArgs: text("tool_args"),
    root: text("root"),
    dialect: text("dialect"),
    envSnapshot: text("env_snapshot"),
    denyCause: text("deny_cause"),
    code: text("code")
});

/** 审批意图策略表（T39 L2，Drizzle schema；feature_key 是 upsert 业务唯一键）。 */
const learnedPolicies = sqliteTable("learned_policies", {
    id: text("id").primaryKey(),
    featureKey: text("feature_key").notNull().unique(),
    layer: integer("layer").notNull(),
    tool: text("tool").notNull(),
    commandName: text("command_name").notNull().default(""),
    dir: text("dir").notNull().default(""),
    sampleCount: integer("sample_count").notNull().default(0),
    allowCount: integer("allow_count").notNull().default(0),
    denyCount: integer("deny_count").notNull().default(0),
    active: integer("active").notNull().default(1),
    source: text("source").notNull().default("stat"),
    updatedAt: integer("updated_at").notNull()
});

/** LLM 归并组规则表（T39，Drizzle schema；matcher 存 JSON 文本）。 */
const llmGroupRules = sqliteTable("llm_group_rules", {
    id: text("id").primaryKey(),
    matcher: text("matcher").notNull(),
    sampleCount: integer("sample_count").notNull().default(0),
    allowCount: integer("allow_count").notNull().default(0),
    denyCount: integer("deny_count").notNull().default(0),
    active: integer("active").notNull().default(1),
    updatedAt: integer("updated_at").notNull()
});

/** 用户删除组规则的屏蔽表（T57，Drizzle schema；matcher 文本唯一）。 */
const llmGroupRuleTombstones = sqliteTable("llm_group_rule_tombstones", {
    id: text("id").primaryKey(),
    matcher: text("matcher").notNull().unique(),
    deletedAt: integer("deleted_at").notNull()
});

/** LLM 整理审计表（T39，Drizzle schema）。 */
const llmTidyRuns = sqliteTable("llm_tidy_runs", {
    id: text("id").primaryKey(),
    createdAt: integer("created_at").notNull(),
    model: text("model").notNull(),
    promptDigest: text("prompt_digest"),
    outputJson: text("output_json"),
    status: text("status").notNull(),
    appliedCount: integer("applied_count").notNull().default(0)
});

/** 二次审批审计表（T48，Drizzle schema；每次调用一行，定位模型误判用）。 */
const secondOpinionEvents = sqliteTable("second_opinion_events", {
    id: text("id").primaryKey(),
    at: integer("at").notNull(),
    sessionId: text("session_id"),
    rootId: text("root_id"),
    tool: text("tool").notNull(),
    toolArgs: text("tool_args"),
    denyCause: text("deny_cause"),
    denyCode: text("deny_code"),
    reason: text("reason"),
    sensitive: integer("sensitive").notNull().default(0),
    switchOn: integer("switch_on").notNull().default(0),
    status: text("status").notNull(),
    verdict: text("verdict"),
    model: text("model"),
    promptSystem: text("prompt_system"),
    promptUser: text("prompt_user"),
    promptDigest: text("prompt_digest"),
    output: text("output"),
    reasoning: text("reasoning"),
    tokenId: text("token_id"),
    ms: integer("ms").notNull(),
    error: text("error")
});

/** 存储面（`learn.ts` 消费；不可用 stub 与真实现同形）。id 由存储层生成（uuidv7）。 */
export interface LearnDb {
    readonly available: boolean;
    /**
     * 不可用时的**具体**原因（可用时为空串）。此前失败一律降级成
     * `UNAVAILABLE`，管理面只能显示笼统的 `db unavailable`——迁移失败、
     * `migrations/` 缺失、`node:sqlite` 打不开全被吞成同一句话，无法定位。
     */
    readonly detail: string;
    recordHit(event: Omit<HitEvent, "id">): void;
    /** 审批事件：弹窗即记、不论结果（T36）。 */
    recordApproval(event: Omit<ApprovalEvent, "id">): void;
    features(): LearnedFeature[];
    /** 归纳写回（upsert 统计列与豁免标记）。 */
    writeFeature(feature: LearnedFeature): void;
    removeFeature(shape: string): boolean;
    search(query: string, limit: number): HitEvent[];
    /** 审批事件的模糊搜索（工具/命令/目录/原因）。 */
    searchApprovals(query: string, limit: number): ApprovalEvent[];
    /** 审批意图策略（T39 L2）：全部行。 */
    policies(): LearnedPolicy[];
    /** 策略写回（upsert，feature_key 是业务唯一键）。 */
    writePolicy(policy: LearnedPolicy): void;
    removePolicy(featureKey: string): boolean;
    /** LLM 归并组规则（T39）：全部行（matcher JSON 损坏的行跳过）。 */
    groupRules(): LlmGroupRule[];
    writeGroupRule(rule: LlmGroupRule): void;
    /** 纯删除（系统僵尸清理用；**不**写屏蔽记录，将来仍可被重新归纳）。 */
    removeGroupRule(id: string): boolean;
    /** 用户主动删除过的组规则（T57）：按删除时间新→旧，matcher 损坏的行跳过。 */
    groupRuleTombstones(): LlmGroupRuleTombstone[];
    /**
     * 用户主动删除（T57）：同一事务内写入屏蔽记录并删除规则行。
     * 查不到或任一步失败都返回 false（事务回滚，不产生半状态）。
     */
    suppressGroupRule(id: string): boolean;
    /**
     * 恢复一条被屏蔽的组规则（T57）：删除屏蔽记录并返回它的 matcher；
     * 不存在返回 undefined（调用方据此立即按真实样本重建组规则）。
     */
    unsuppressGroupRule(id: string): GroupMatcher | undefined;
    /** LLM 整理审计（T39）：追加一行。 */
    recordTidyRun(run: Omit<LlmTidyRun, "id">): void;
    /** LLM 整理审计：最近 `limit` 行（新→旧）。 */
    tidyRuns(limit: number): LlmTidyRun[];
    /** 二次审批审计（T48）：追加一行（每次 agent 调用一行）。 */
    recordSecondOpinion(event: Omit<SecondOpinionEvent, "id">): void;
    /** 二次审批审计：最近 `limit` 行（新→旧，供开发者定位误判）。 */
    secondOpinionEvents(limit: number): SecondOpinionEvent[];
    /** 重置全部学习数据（T39 设置页按钮）：清空全部学习表（含 T57 屏蔽记录）。 */
    resetAll(): void;
    /** 事件保留期压实（`at` 早于 `olderThanMs` 的行删除）。 */
    prune(olderThanMs: number): void;
    close(): void;
}

/** 不可用 stub 的工厂：带具体原因（迁移/驱动/损坏各不相同，便于定位）。 */
export function unavailableDb(detail: string): LearnDb {
    return {
        available: false,
        detail,
        recordHit: () => {
        },
        recordApproval: () => {
        },
        features: () => [],
        writeFeature: () => {
        },
        removeFeature: () => false,
        search: () => [],
        searchApprovals: () => [],
        policies: () => [],
        writePolicy: () => {
        },
        removePolicy: () => false,
        groupRules: () => [],
        writeGroupRule: () => {
        },
        removeGroupRule: () => false,
        groupRuleTombstones: () => [],
        suppressGroupRule: () => false,
        unsuppressGroupRule: () => void 0,
        recordTidyRun: () => {
        },
        tidyRuns: () => [],
        recordSecondOpinion: () => {
        },
        secondOpinionEvents: () => [],
        resetAll: () => {
        },
        prune: () => {
        },
        close: () => {
        }
    };
}

/** 不可用 stub：一切操作静默成功/空集 —— 学习不持久，门禁不受影响。 */
export const UNAVAILABLE: LearnDb = unavailableDb("database unavailable");

/** `node:sqlite` 的 `DatabaseSync` 最小形状（PRAGMA/DDL 面，按用到的收窄）。 */
interface RawSqlite {
    exec(sql: string): void;
    prepare(sql: string): {get(...params: Array<unknown>): Record<string, unknown> | undefined};
    close(): void;
}

/** 错误原因的单行摘要（诊断用；不含堆栈、不泄露数据）。 */
function errorMessageOf(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
}

/**
 * 定位 `migrations/`（版本化 SQL，随包分发）：源码直跑（`src/host/`）与
 * 产物（`lib/`）两种布局都找，向上最多四级。
 */
function migrationsDir(): string | undefined {
    let dir = fileURLToPath(new URL(".", import.meta.url));
    for (let depth = 0; depth < 4; depth += 1) {
        if (existsSync(join(dir, "migrations", "0001_init.up.sql"))) return join(dir, "migrations");
        const parent = join(dir, "..");
        if (parent === dir) break;
        dir = parent;
    }
    return void 0;
}

/**
 * 打开（或创建）学习库。任何失败（`node:sqlite`/drizzle 缺席、迁移失败、
 * db 损坏）都返回 {@link UNAVAILABLE} —— fail-safe：宁可失去学习，
 * 绝不影响门禁。
 *
 * schema 演进走 Flyway 式迁移（`migrations/` 版本化 SQL + `_migrations`
 * 历史表，启动时应用 pending 迁移）；破坏性约定写在迁移文件内容里。
 */
export async function openLearnDb(path: string): Promise<LearnDb> {
    // 1) 迁移（独立连接，跑完即关，与下方查询连接串行）。
    try {
        const directory = migrationsDir();
        if (directory === void 0) return unavailableDb("migrations directory not found");
        const migrator = new Migrator({driver: "sqlite", database: path, directory, table: "_migrations"});
        await migrator.connect();
        await migrator.up();
        await migrator.disconnect();
    } catch (error) {
        return unavailableDb(`migration failed: ${errorMessageOf(error)}`);
    }
    // 2) 查询连接（Drizzle + node:sqlite；失败=UNAVAILABLE）。
    let raw: RawSqlite | undefined;
    try {
        const nodeRequire = createRequire(import.meta.url);
        const sqlite = nodeRequire("node:sqlite") as {DatabaseSync: new (path: string) => RawSqlite};
        raw = new sqlite.DatabaseSync(path);
        raw.exec("PRAGMA journal_mode = WAL;");
    } catch (error) {
        try {
            raw?.close();
        } catch {
            // 关闭失败无所谓，直接走降级。
        }
        return unavailableDb(`sqlite open failed: ${errorMessageOf(error)}`);
    }
    const client = raw;
    const db = drizzle({client: client as never});
    return {
        available: true,
        detail: "",
        recordHit(event) {
            try {
                db.insert(hitEvents).values({
                    id: uuidv7(),
                    at: event.at,
                    tool: event.tool,
                    command: event.command.slice(0, 2048),
                    token: event.token.slice(0, 512),
                    shapeSig: event.shapeSig,
                    commandName: event.commandName.slice(0, 256),
                    role: event.role,
                    shape: event.shape,
                    hitReason: event.hitReason,
                    isFocus: event.isFocus ? 1 : 0,
                    sessionId: event.sessionId,
                    verdict: event.verdict
                }).run();
            } catch {
                // 单行写失败只丢这一条统计。
            }
        },
        recordApproval(event) {
            try {
                db.insert(approvalEvents).values({
                    id: uuidv7(),
                    at: event.at,
                    tool: event.tool,
                    command: event.command.slice(0, 4096),
                    commandName: event.commandName.slice(0, 256) || null,
                    dir: event.dir,
                    reason: event.reason.slice(0, 2048),
                    targets: event.targets.slice(0, 4096),
                    sensitive: event.sensitive ? 1 : 0,
                    verdict: event.verdict,
                    channel: event.channel,
                    ms: event.ms,
                    sessionId: event.sessionId,
                    // T47 诊断列：空串统一写 NULL（老行形态一致，读取侧 `?? ""`）。
                    token: (event.token ?? "").slice(0, 512) || null,
                    shapeSig: (event.shapeSig ?? "").slice(0, 256) || null,
                    hitReason: (event.hitReason ?? "").slice(0, 32) || null,
                    hitRule: (event.hitRule ?? "").slice(0, 64) || null,
                    scanSource: (event.scanSource ?? "").slice(0, 32) || null,
                    gateLayers: (event.gateLayers ?? "").slice(0, 2048) || null,
                    toolArgs: (event.toolArgs ?? "").slice(0, 4096) || null,
                    root: (event.root ?? "").slice(0, 1024) || null,
                    dialect: (event.dialect ?? "").slice(0, 16) || null,
                    envSnapshot: (event.envSnapshot ?? "").slice(0, 2048) || null,
                    denyCause: (event.denyCause ?? "").slice(0, 64) || null,
                    code: (event.code ?? "").slice(0, 128) || null
                }).run();
            } catch {
                // 单行写失败只丢这一条事件。
            }
        },
        features() {
            try {
                return db.select().from(learnedExemptions).all().map((row) => ({
                    shape: row.shape,
                    allowCount: row.allowCount,
                    denyCount: row.denyCount,
                    timeoutCount: row.timeoutCount,
                    exempt: row.exempt === 1,
                    updatedAt: row.updatedAt
                }));
            } catch {
                return [];
            }
        },
        writeFeature(feature) {
            try {
                db.insert(learnedExemptions).values({
                    id: uuidv7(),
                    shape: feature.shape,
                    allowCount: feature.allowCount,
                    denyCount: feature.denyCount,
                    timeoutCount: feature.timeoutCount,
                    exempt: feature.exempt ? 1 : 0,
                    updatedAt: feature.updatedAt
                }).onConflictDoUpdate({
                    target: learnedExemptions.shape,
                    set: {
                        allowCount: feature.allowCount,
                        denyCount: feature.denyCount,
                        timeoutCount: feature.timeoutCount,
                        exempt: feature.exempt ? 1 : 0,
                        updatedAt: feature.updatedAt
                    }
                }).run();
            } catch {
                // 写回失败下轮重新归纳。
            }
        },
        removeFeature(shape) {
            try {
                const existing = db.select().from(learnedExemptions).where(eq(learnedExemptions.shape, shape)).get();
                db.delete(learnedExemptions).where(eq(learnedExemptions.shape, shape)).run();
                return existing !== void 0;
            } catch {
                return false;
            }
        },
        search(query, limit) {
            try {
                const needle = `%${query.replace(/[%_]/g, " ")}%`;
                return db.select().from(hitEvents)
                    .where(or(likeToken(needle), likeCommand(needle), likeShape(needle)))
                    .orderBy(desc(hitEvents.at))
                    .limit(Math.max(1, Math.min(limit, 500)))
                    .all()
                    .map((row) => ({
                        id: String(row.id),
                        at: row.at,
                        tool: row.tool,
                        command: row.command ?? "",
                        token: row.token,
                        shapeSig: row.shapeSig,
                        commandName: row.commandName ?? "",
                        role: row.role,
                        shape: row.shape,
                        hitReason: row.hitReason,
                        isFocus: row.isFocus === 1,
                        sessionId: row.sessionId ?? "",
                        verdict: row.verdict
                    }));
            } catch {
                return [];
            }
        },
        searchApprovals(query, limit) {
            try {
                const needle = `%${query.replace(/[%_]/g, " ")}%`;
                return db.select().from(approvalEvents)
                    .where(or(like(approvalEvents.tool, needle), like(approvalEvents.command, needle), like(approvalEvents.dir, needle), like(approvalEvents.reason, needle), like(approvalEvents.verdict, needle)))
                    .orderBy(desc(approvalEvents.at))
                    .limit(Math.max(1, Math.min(limit, 500)))
                    .all()
                    .map((row) => ({
                        id: String(row.id),
                        at: row.at,
                        tool: row.tool,
                        command: row.command ?? "",
                        commandName: row.commandName ?? "",
                        dir: row.dir,
                        reason: row.reason ?? "",
                        targets: row.targets ?? "[]",
                        sensitive: row.sensitive === 1,
                        verdict: row.verdict,
                        channel: row.channel,
                        ms: row.ms,
                        sessionId: row.sessionId ?? "",
                        // T47：诊断列只读取、不进模糊搜索面（查询契约不变）。
                        token: row.token ?? "",
                        shapeSig: row.shapeSig ?? "",
                        hitReason: row.hitReason ?? "",
                        hitRule: row.hitRule ?? "",
                        scanSource: row.scanSource ?? "",
                        gateLayers: row.gateLayers ?? "",
                        toolArgs: row.toolArgs ?? "",
                        root: row.root ?? "",
                        dialect: row.dialect ?? "",
                        envSnapshot: row.envSnapshot ?? "",
                        denyCause: row.denyCause ?? "",
                        code: row.code ?? ""
                    }));
            } catch {
                return [];
            }
        },
        policies() {
            try {
                return db.select().from(learnedPolicies).all().map((row) => ({
                    id: String(row.id),
                    featureKey: row.featureKey,
                    layer: row.layer,
                    tool: row.tool,
                    commandName: row.commandName ?? "",
                    dir: row.dir ?? "",
                    sampleCount: row.sampleCount,
                    allowCount: row.allowCount,
                    denyCount: row.denyCount,
                    active: row.active === 1,
                    source: row.source ?? "stat",
                    updatedAt: row.updatedAt
                }));
            } catch {
                return [];
            }
        },
        writePolicy(policy) {
            try {
                const values = {
                    featureKey: policy.featureKey,
                    layer: policy.layer,
                    tool: policy.tool,
                    commandName: policy.commandName.slice(0, 256),
                    dir: policy.dir.slice(0, 1024),
                    sampleCount: policy.sampleCount,
                    allowCount: policy.allowCount,
                    denyCount: policy.denyCount,
                    active: policy.active ? 1 : 0,
                    source: policy.source,
                    updatedAt: policy.updatedAt
                };
                db.insert(learnedPolicies).values({id: uuidv7(), ...values})
                    .onConflictDoUpdate({target: learnedPolicies.featureKey, set: values})
                    .run();
            } catch {
                // 写回失败下轮重新归纳。
            }
        },
        removePolicy(featureKey) {
            try {
                const existing = db.select().from(learnedPolicies).where(eq(learnedPolicies.featureKey, featureKey)).get();
                db.delete(learnedPolicies).where(eq(learnedPolicies.featureKey, featureKey)).run();
                return existing !== void 0;
            } catch {
                return false;
            }
        },
        groupRules() {
            try {
                const rules: LlmGroupRule[] = [];
                for (const row of db.select().from(llmGroupRules).all()) {
                    const matcher = parseMatcher(row.matcher);
                    // matcher JSON 损坏的行跳过（fail-safe：坏规则不参与判定）。
                    if (matcher === void 0) continue;
                    rules.push({
                        id: String(row.id),
                        matcher,
                        sampleCount: row.sampleCount,
                        allowCount: row.allowCount,
                        denyCount: row.denyCount,
                        active: row.active === 1,
                        updatedAt: row.updatedAt
                    });
                }
                return rules;
            } catch {
                return [];
            }
        },
        writeGroupRule(rule) {
            try {
                const values = {
                    matcher: JSON.stringify(rule.matcher),
                    sampleCount: rule.sampleCount,
                    allowCount: rule.allowCount,
                    denyCount: rule.denyCount,
                    active: rule.active ? 1 : 0,
                    updatedAt: rule.updatedAt
                };
                db.insert(llmGroupRules).values({id: rule.id, ...values})
                    .onConflictDoUpdate({target: llmGroupRules.id, set: values})
                    .run();
            } catch {
                // 写回失败下轮整理重试。
            }
        },
        removeGroupRule(id) {
            try {
                const existing = db.select().from(llmGroupRules).where(eq(llmGroupRules.id, id)).get();
                db.delete(llmGroupRules).where(eq(llmGroupRules.id, id)).run();
                return existing !== void 0;
            } catch {
                return false;
            }
        },
        groupRuleTombstones() {
            try {
                const tombstones: LlmGroupRuleTombstone[] = [];
                for (const row of db.select().from(llmGroupRuleTombstones)
                    .orderBy(desc(llmGroupRuleTombstones.deletedAt))
                    .all()) {
                    const matcher = parseMatcher(row.matcher);
                    if (matcher === void 0) continue;
                    tombstones.push({id: String(row.id), matcher, deletedAt: row.deletedAt});
                }
                return tombstones;
            } catch {
                return [];
            }
        },
        suppressGroupRule(id) {
            try {
                return db.transaction((tx) => {
                    const existing = tx.select().from(llmGroupRules).where(eq(llmGroupRules.id, id)).get();
                    if (existing === void 0) return false;
                    const matcher = parseMatcher(existing.matcher);
                    // matcher 损坏的行无法按语义屏蔽，但用户既然点了删除就删掉它。
                    if (matcher !== void 0) {
                        const values = {id: uuidv7(), deletedAt: Date.now()};
                        tx.insert(llmGroupRuleTombstones).values({...values, matcher: JSON.stringify(matcher)})
                            .onConflictDoUpdate({target: llmGroupRuleTombstones.matcher, set: {deletedAt: values.deletedAt}})
                            .run();
                    }
                    tx.delete(llmGroupRules).where(eq(llmGroupRules.id, id)).run();
                    return true;
                });
            } catch {
                return false;
            }
        },
        unsuppressGroupRule(id) {
            try {
                return db.transaction((tx) => {
                    const existing = tx.select().from(llmGroupRuleTombstones).where(eq(llmGroupRuleTombstones.id, id)).get();
                    if (existing === void 0) return void 0;
                    const matcher = parseMatcher(existing.matcher);
                    tx.delete(llmGroupRuleTombstones).where(eq(llmGroupRuleTombstones.id, id)).run();
                    return matcher;
                });
            } catch {
                return void 0;
            }
        },
        recordTidyRun(run) {
            try {
                db.insert(llmTidyRuns).values({
                    id: uuidv7(),
                    createdAt: run.createdAt,
                    model: run.model.slice(0, 256),
                    promptDigest: run.promptDigest.slice(0, 512),
                    outputJson: run.outputJson.slice(0, 65_536),
                    status: run.status,
                    appliedCount: run.appliedCount
                }).run();
            } catch {
                // 审计单行写失败不阻塞整理。
            }
        },
        tidyRuns(limit) {
            try {
                return db.select().from(llmTidyRuns)
                    .orderBy(desc(llmTidyRuns.createdAt))
                    .limit(Math.max(1, Math.min(limit, 200)))
                    .all()
                    .map((row) => ({
                        id: String(row.id),
                        createdAt: row.createdAt,
                        model: row.model,
                        promptDigest: row.promptDigest ?? "",
                        outputJson: row.outputJson ?? "",
                        status: row.status,
                        appliedCount: row.appliedCount
                    }));
            } catch {
                return [];
            }
        },
        recordSecondOpinion(event) {
            try {
                db.insert(secondOpinionEvents).values({
                    id: uuidv7(),
                    at: event.at,
                    sessionId: event.sessionId.slice(0, 256) || null,
                    rootId: event.rootId.slice(0, 256) || null,
                    tool: event.tool.slice(0, 256),
                    toolArgs: event.toolArgs.slice(0, 8192) || null,
                    denyCause: event.denyCause.slice(0, 64) || null,
                    denyCode: event.denyCode.slice(0, 128) || null,
                    reason: event.reason.slice(0, 4096) || null,
                    sensitive: event.sensitive ? 1 : 0,
                    switchOn: event.switchOn ? 1 : 0,
                    status: event.status.slice(0, 64),
                    verdict: event.verdict.slice(0, 32) || null,
                    model: event.model.slice(0, 256) || null,
                    // 提示词与模型返回是排查误判的主证据：留足余量（16 万字符），
                    // 超出只截断、绝不因长度丢整行。
                    promptSystem: event.promptSystem.slice(0, 65_536) || null,
                    promptUser: event.promptUser.slice(0, 65_536) || null,
                    promptDigest: event.promptDigest.slice(0, 128) || null,
                    output: event.output.slice(0, 65_536) || null,
                    reasoning: event.reasoning.slice(0, 8192) || null,
                    tokenId: event.tokenId.slice(0, 128) || null,
                    ms: event.ms,
                    error: event.error.slice(0, 4096) || null
                }).run();
            } catch {
                // 审计单行写失败只丢这一条记录（绝不反过来阻塞审批流程）。
            }
        },
        secondOpinionEvents(limit) {
            try {
                return db.select().from(secondOpinionEvents)
                    .orderBy(desc(secondOpinionEvents.at))
                    .limit(Math.max(1, Math.min(limit, 200)))
                    .all()
                    .map((row) => ({
                        id: String(row.id),
                        at: row.at,
                        sessionId: row.sessionId ?? "",
                        rootId: row.rootId ?? "",
                        tool: row.tool,
                        toolArgs: row.toolArgs ?? "",
                        denyCause: row.denyCause ?? "",
                        denyCode: row.denyCode ?? "",
                        reason: row.reason ?? "",
                        sensitive: row.sensitive === 1,
                        switchOn: row.switchOn === 1,
                        status: row.status,
                        verdict: row.verdict ?? "",
                        model: row.model ?? "",
                        promptSystem: row.promptSystem ?? "",
                        promptUser: row.promptUser ?? "",
                        promptDigest: row.promptDigest ?? "",
                        output: row.output ?? "",
                        reasoning: row.reasoning ?? "",
                        tokenId: row.tokenId ?? "",
                        ms: row.ms,
                        error: row.error ?? ""
                    }));
            } catch {
                return [];
            }
        },
        resetAll() {
            try {
                db.delete(hitEvents).run();
                db.delete(learnedExemptions).run();
                db.delete(learnedPolicies).run();
                db.delete(llmGroupRules).run();
                db.delete(llmGroupRuleTombstones).run();
                db.delete(llmTidyRuns).run();
                db.delete(approvalEvents).run();
            } catch {
                // 清空失败：设置页重试即可，绝不半清半用。
            }
        },
        prune(olderThanMs) {
            try {
                db.delete(hitEvents).where(lt(hitEvents.at, olderThanMs)).run();
                db.delete(approvalEvents).where(lt(approvalEvents.at, olderThanMs)).run();
                // T48：二次审批审计是**审计**而非学习数据 —— 只按保留期压实，
                // 不被 resetAll 清掉（重置学习不该抹掉误判现场）。
                db.delete(secondOpinionEvents).where(lt(secondOpinionEvents.at, olderThanMs)).run();
            } catch {
                // 压实失败下轮再来。
            }
        },
        close() {
            try {
                client.close();
            } catch {
                // 已关或已损坏。
            }
        }
    };
}

// 搜索谓词（拆成小函数保持可读）。
const likeToken = (pattern: string) => like(hitEvents.token, pattern);
const likeCommand = (pattern: string) => like(hitEvents.command, pattern);
const likeShape = (pattern: string) => like(hitEvents.shapeSig, pattern);

/** matcher JSON 解析（损坏/畸形返回 undefined=跳过该规则，fail-safe）。 */
function parseMatcher(raw: string): GroupMatcher | undefined {
    try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (typeof parsed !== "object" || parsed === null) return void 0;
        return {
            tool: typeof parsed.tool === "string" ? parsed.tool : "",
            command: typeof parsed.command === "string" ? parsed.command : "",
            dir: typeof parsed.dir === "string" ? parsed.dir : ""
        };
    } catch {
        return void 0;
    }
}
