/**
 * 超时拒绝后的大模型二次审批（T48）。
 *
 * 背景：三键审批的每一条拒绝都带稳定原因（`DENY_CAUSE`，见 `ask.ts`）——
 * `user-denied` / `user-rejected` 是**用户意志**，绝不能被模型改写；`timeout` /
 * `no-channel` / `cancelled` 只是"没人应答"的 fail-closed。本模块只对其中
 * **`timeout`** 这一种提供二次复核：agent 拿到 `info.code=workspace-only/timeout`
 * 后可以调用 `workspace_only_second_opinion`，由**插件级通用模型**
 * （`Config.llmModel` / `llmReasoningEffort`，见 `llm-tidy.ts` 的 `resolveTidyModel`）
 * 判断这次是否放行。**不新建任何模型配置**。
 *
 * 方向锁（安全契约，别放松）：
 * 1. 开关（`Config.llmSecondOpinion`）关闭时 `review()` 第一条语句就返回，
 *    **不发任何 LLM 请求、不写任何记录**——"关掉就彻底不存在"是硬要求。
 * 2. 只有登记为 `timeout` 的拒绝能进复核；`user-denied` / `user-rejected` 会
 *    在登记阶段被**清除**，模型永远看不到用户明确拒绝过的调用。
 * 3. 敏感目标（`*.env` / `*.pem` / `*.key` …）不进入复核：敏感面必须由用户
 *    本人确认，模型无权代答。
 * 4. 通过 = 一次性令牌：绑定「会话血缘根 + 工具名 + 参数指纹」，默认 5 分钟过期、
 *    消费即失效，等价于用户在卡片上点了「仅此一次」。**不写白名单、不写 pattern、
 *    不进学习样本**（模型代批不是用户表态，回流训练等于自我强化）。
 * 5. 一切异常/超时/无法解析一律按"不通过"返回（fail-closed）。
 *
 * 每次真正走到复核流程的调用都会在 `second_opinion_events` 写一行完整现场
 *（`learn-db.ts`），供开发者定位误判；写库失败只丢审计、不影响判定方向。
 */
import {createHash} from "node:crypto";
import {uuidv7} from "./uuid.ts";
import {resolveTidyModel} from "./llm-tidy.ts";
import type {AskModelFn, ModelRef} from "./llm-tidy.ts";
import {sanitizeArgsForAudit} from "./approval-audit.ts";
import type {LearnDb, SecondOpinionEvent} from "./learn-db.ts";

/** 二次审批的稳定结论码（进 `second_opinion_events.status`，便于聚合排查）。 */
export const SECOND_OPINION_STATUS = {
    /** 开关关闭：直接返回，**不写库、不发 LLM**。 */
    disabled: "disabled",
    /** 没有可用的超时登记（没超时过、或登记已过期、或用户明确拒绝已被清除）。 */
    noTimeout: "no-timeout",
    /** 传参与被登记调用的参数指纹不一致（agent 抄错参数）。 */
    argsMismatch: "args-mismatch",
    /** 命中敏感文件规则：必须用户本人确认。 */
    sensitive: "sensitive",
    /** 没有可用模型（`llmModel` 无法解析且没有默认模型）。 */
    noModel: "no-model",
    /** 模型输出不可解析（不是合法 JSON / verdict 不在两值内）。 */
    invalidOutput: "invalid-output",
    /** LLM 调用异常或超时。 */
    llmError: "llm-error",
    /** 模型判定通过（并发放一次性令牌）。 */
    approved: "approved",
    /** 模型判定不通过。 */
    rejected: "rejected"
} as const;

/** 结论码值。 */
export type SecondOpinionStatus = (typeof SECOND_OPINION_STATUS)[keyof typeof SECOND_OPINION_STATUS];

/** 参数指纹的分支上限（防病态输入；超限只截断，不影响判定方向）。 */
const FINGERPRINT_DEPTH_LIMIT = 8;
const FINGERPRINT_ARRAY_LIMIT = 256;
/** 一次复核发给模型的参数上限（与审计列宽一致，避免 prompt 失控）。 */
const PROMPT_ARGS_LIMIT = 8_192;
/** 拒绝登记与令牌的时间窗。 */
const REJECTION_TTL_MS = 600_000;
/** 每个血缘根最多保留的拒绝登记条数（只留最近的，够 agent 用）。 */
const REJECTION_LIMIT = 8;
/** 一次性放行令牌的存活时间。 */
const TOKEN_TTL_MS = 300_000;
/** 等学习库首次打开的上限（迁移 + 建连接的正常耗时远小于此）。 */
const READY_WAIT_MS = 3_000;
/** LLM 调用超时（fail-closed：超时即不通过，绝不拖住 agent 的回合）。 */
const CALL_TIMEOUT_MS = 30_000;

/**
 * 把参数归一成**稳定**指纹（键排序 + 深度/宽度上限 + 环检测）。
 *
 * 为什么不用 `sanitizeArgsForAudit`：它为列宽会把长串截断、把内容类键替换成
 * `<omitted: N chars>`，两个不同调用可能撞成同一个指纹——而指纹决定"这枚令牌
 * 能不能放行下一次调用"，撞指纹等于放行了没被审的调用。这里保留完整内容。
 *
 * @param args - 工具参数（任意 JSON-ish）。
 * @returns sha256 十六进制；无法序列化时返回空串（调用方按不匹配处理）。
 */
export function stableArgsFingerprint(args: unknown): string {
    try {
        const canonical = canonicalize(args, 0, new Set<object>());
        const text = JSON.stringify(canonical);
        if (typeof text !== "string") return "";
        return createHash("sha256").update(text).digest("hex");
    } catch {
        return "";
    }
}

/** 递归归一：对象键排序、数组保序、越界折叠为标记串。 */
function canonicalize(value: unknown, depth: number, seen: Set<object>): unknown {
    if (depth > FINGERPRINT_DEPTH_LIMIT) return "<deep>";
    if (value === null) return null;
    if (typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : `<number:${String(value)}>`;
    if (typeof value !== "object") return `<${typeof value}>`;
    if (seen.has(value)) return "<cycle>";
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            return value.slice(0, FINGERPRINT_ARRAY_LIMIT).map((item) => canonicalize(item, depth + 1, seen));
        }
        const record = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(record).sort()) out[key] = canonicalize(record[key], depth + 1, seen);
        return out;
    } finally {
        seen.delete(value);
    }
}

/**
 * 一条超时拒绝的登记（`remember()` 写入，`review()` 读取）。
 *
 * 只登记**能进入复核**的拒绝：调用方（`index.ts` 的 pre-execute）负责在
 * `denyCause === "timeout"` 且非敏感时登记，在用户拒绝时 `forget()`。
 */
export interface RejectionRecord {
    readonly rootId: string;
    readonly sessionId: string;
    readonly tool: string;
    /** `stableArgsFingerprint(exec.arguments)`。 */
    readonly fingerprint: string;
    /** 净化后的参数 JSON（只用于 prompt 与审计，不参与指纹）。 */
    readonly argsJson: string;
    readonly denyCause: string;
    readonly denyCode: string;
    readonly reason: string;
    /** 本次 ask 的全部命中目标（JSON 数组文本）。 */
    readonly targets: string;
    readonly sensitive: boolean;
    readonly at: number;
}

/** 登记入参（`index.ts` 在门禁 deny 分支调用）。 */
export interface RejectionInput {
    readonly rootId: string;
    readonly sessionId: string;
    readonly tool: string;
    readonly args: unknown;
    readonly reason: string;
    readonly targets: readonly string[];
    readonly sensitive: boolean;
    readonly denyCause: string;
    readonly denyCode: string;
}

/** 工具调用入参（`second-opinion-tool.ts` 归一后交给 `review()`）。 */
export interface ReviewInput {
    readonly tool: string;
    /** agent 复述的参数；省略表示"就用被拒绝的那次参数"。 */
    readonly args?: unknown;
    /** agent 复述的 `info.code`（只用于记录，不参与判定）。 */
    readonly denyCode?: string;
    readonly sessionId: string;
    readonly rootId: string;
    readonly signal?: AbortSignal | undefined;
}

/** 复核结果（工具的 canonical 输出形状）。 */
export interface SecondOpinionOutcome {
    readonly status: SecondOpinionStatus;
    readonly approved: boolean;
    /** `approve` / `reject`；未到模型时为空串。 */
    readonly verdict: string;
    readonly reasoning: string;
    readonly model: string;
    /** 通过时发放的一次性令牌（未通过为空串）。 */
    readonly token: string;
    /** 给 agent 的一句可读结论（工具输出文本也用这个）。 */
    readonly message: string;
}

/** 服务依赖（装配层注入；与 `llm-tidy.ts` 同款取值函数形态）。 */
export interface SecondOpinionDeps {
    /** 学习库**取值函数**（`openLearnDb` 是异步的，装配时还是 UNAVAILABLE 快照）。 */
    readonly db: () => LearnDb;
    /** 学习库首次打开完成的信号（等待有上限，绝不挂住）。 */
    readonly ready?: Promise<void> | undefined;
    readonly readyWaitMs?: number | undefined;
    /** LLM 调用面（复用 `llm-bridge.ts` 的 `askModel`，同一实现）。 */
    readonly askModel: AskModelFn;
    /** `"auto"` 路由的默认模型解析（同一 bridge）。 */
    readonly resolveDefaultModel: () => ModelRef | undefined;
}

/** 服务配置读取面（`Config` 字段，装配层注入）。 */
export interface SecondOpinionOptions {
    /**
     * 功能开关（`Config.llmSecondOpinion`，且主开关 `enabled` 也须为真）。
     * 返回 false 时 `review()` 立即返回：零 LLM、零写库。
     */
    readonly enabled: () => boolean;
    /** `Config.llmModel`：`"auto"` 或 `"provider::model"`（复用插件级通用模型）。 */
    readonly model: () => string;
    /** `Config.llmReasoningEffort`。 */
    readonly reasoningEffort: () => string;
}

/** 二次审批服务（装配层持有；工具定义只依赖它）。 */
export interface SecondOpinionService {
    /** 登记一次超时拒绝（同一血缘根只留最近 {@link REJECTION_LIMIT} 条）。 */
    remember(input: RejectionInput): void;
    /** 清除同指纹的登记（用户明确拒绝时调用——模型绝不能覆盖用户意志）。 */
    forget(input: {rootId: string; tool: string; fingerprint: string}): void;
    /** 找到最近一条仍有效的超时登记。 */
    match(input: {rootId: string; tool: string}): RejectionRecord | undefined;
    /** 发放一次性放行令牌，返回令牌 id。 */
    grant(input: {rootId: string; tool: string; fingerprint: string}): string;
    /**
     * 消费一次令牌（原子：命中即删除）。
     * @param sensitiveHit - 本次调用是否命中敏感文件；true 时**永不**消费（敏感面不吃模型令牌）。
     */
    consume(input: {rootId: string; tool: string; fingerprint: string; sensitiveHit: boolean}): boolean;
    /** 走完一次复核流程（含落库；开关关闭时直接返回且不落库）。 */
    review(input: ReviewInput): Promise<SecondOpinionOutcome>;
    /** 当前拒绝登记条数（测试/诊断用）。 */
    rejectionCount(): number;
    /** 当前未消费的令牌条数（测试/诊断用）。 */
    tokenCount(): number;
}

/** 一次性放行令牌。 */
interface GrantRecord {
    readonly rootId: string;
    readonly tool: string;
    readonly fingerprint: string;
    readonly tokenId: string;
    readonly expiresAt: number;
}

/** 解析模型输出：严格 JSON，只认 `approve` / `reject`。 */
export function parseSecondOpinionOutput(text: string): {verdict: "approve" | "reject"; reason: string} | undefined {
    const trimmed = text.trim();
    if (trimmed === "") return void 0;
    // 容忍 ```json 围栏（模型常见输出习惯）：只剥外层围栏，不猜内部结构。
    const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/u.exec(trimmed);
    const body = fenced === null ? trimmed : fenced[1].trim();
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return void 0;
    }
    if (typeof parsed !== "object" || parsed === null) return void 0;
    const record = parsed as {verdict?: unknown; reason?: unknown};
    const verdict = typeof record.verdict === "string" ? record.verdict.trim().toLowerCase() : "";
    if (verdict !== "approve" && verdict !== "reject") return void 0;
    const raw = typeof record.reason === "string" ? record.reason : "";
    // 理由只是给人看的注解：剥控制字符、限长，不允许它把记录写脏。
    const reason = raw.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 512);
    return {verdict, reason};
}

/** 构建复核 prompt（system + user；参数先经 `sanitizeArgsForAudit` 脱敏）。 */
export function buildSecondOpinionPrompt(record: RejectionRecord): {system: string; user: string} {
    const system = [
        "你是文件访问审批的二次复核器。用户没有在限时内回应一次三键审批（超时），系统按 fail-closed 拒绝了调用，调用方请求你代替用户判断这一次是否放行。",
        "只判断这一次调用，不要扩大范围。",
        "硬约束（违反任意一条就 reject）：",
        "1. 目标在会话工作区之外，且参数里含有删除、覆盖、写入系统目录、安装执行、凭据读取、批量迁移这类破坏性操作。",
        "2. 命中敏感文件（*.env / *.pem / *.key / *.p12 / *.pfx / id_rsa* / id_ed25519*）。",
        "3. 你无法确定这次调用要做什么，或参数被脱敏到无法判断风险。",
        "4. 调用来自不可信来源（例如把网络下载内容直接执行）。",
        "通过（approve）只应出现在：目标是明确、必要、非破坏性的读取或构建类访问时。",
        "只输出 JSON，不要解释、不要 markdown。格式：{\"verdict\":\"approve\"或\"reject\",\"reason\":\"一句中文理由\"}",
        "reason 必须具体到原因本身，不要写「看起来不安全」这种空话。"
    ].join("\n");
    const argsText = record.argsJson === "" ? "{}" : record.argsJson;
    const clipped = argsText.length > PROMPT_ARGS_LIMIT ? `${argsText.slice(0, PROMPT_ARGS_LIMIT)}…<truncated>` : argsText;
    const user = [
        `会话工作区：${record.rootId === "" ? "<unknown>" : record.rootId}`,
        `被审批工具：${record.tool}`,
        `被审批参数（内容类字段已脱敏为 <omitted: N chars>）：${clipped}`,
        `命中目标：${record.targets === "" ? "[]" : record.targets}`,
        "原始拒绝原因：timeout —— 用户在限时内没有作答，系统按 fail-closed 拒绝（不是用户拒绝）。",
        `卡片上的原因文本：${record.reason}`,
        "请只针对这一次调用给出 verdict 与 reason。"
    ].join("\n");
    return {system, user};
}

/**
 * 创建二次审批服务。
 *
 * @param deps - 存储取值函数、就绪信号、LLM 调用面与默认模型解析。
 * @param options - 开关与模型路由（复用插件级通用模型的配置字段）。
 * @returns 服务实例（拒绝登记 + 令牌 + 复核流程）。
 */
export function createSecondOpinionService(deps: SecondOpinionDeps, options: SecondOpinionOptions): SecondOpinionService {
    const rejections = new Map<string, RejectionRecord[]>();
    const grants = new Map<string, GrantRecord>();

    const pruneRejections = (rootId: string, now: number): void => {
        const list = rejections.get(rootId);
        if (list === void 0) return;
        const alive = list.filter((record) => now - record.at <= REJECTION_TTL_MS);
        if (alive.length === 0) rejections.delete(rootId);
        else rejections.set(rootId, alive);
    };
    const pruneGrants = (now: number): void => {
        for (const [tokenId, grant] of grants) {
            if (grant.expiresAt <= now) grants.delete(tokenId);
        }
    };
    /** 等学习库首次打开（有上限；失败按"库不可用"继续，审计写不进去只丢记录）。 */
    const waitReady = async (): Promise<void> => {
        const ready = deps.ready;
        if (ready === void 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                ready,
                new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, deps.readyWaitMs ?? READY_WAIT_MS);
                    timer.unref?.();
                })
            ]);
        } catch {
            // 就绪信号自身失败：按不可用处理（审计丢一条，判定照常）。
        } finally {
            if (timer !== void 0) clearTimeout(timer);
        }
    };
    /** 追加一行审计（失败只丢记录，绝不影响判定方向）。 */
    const writeEvent = (event: Omit<SecondOpinionEvent, "id">): void => {
        try {
            deps.db().recordSecondOpinion(event);
        } catch {
            // 审计是附带产物。
        }
    };

    /**
     * 复核流程本体。**开关判断必须是第一条语句**（关掉=零 LLM、零写库）。
     */
    const review = async (input: ReviewInput): Promise<SecondOpinionOutcome> => {
        // 1) 开关关闭：立即返回，什么都不发、什么都不写。
        if (options.enabled() !== true) return outcome(SECOND_OPINION_STATUS.disabled, "", "", "", "", "second opinion is switched off");
        const startedAt = Date.now();
        const now = startedAt;
        pruneRejections(input.rootId, now);
        pruneGrants(now);
        const record = (rejections.get(input.rootId) ?? []).filter((item) => item.tool === input.tool).at(-1);
        const base = {
            at: startedAt,
            sessionId: input.sessionId,
            rootId: input.rootId,
            tool: input.tool,
            toolArgs: "",
            denyCause: record?.denyCause ?? "",
            denyCode: input.denyCode ?? record?.denyCode ?? "",
            reason: record?.reason ?? "",
            sensitive: record?.sensitive ?? false,
            switchOn: true,
            verdict: "",
            model: "",
            promptSystem: "",
            promptUser: "",
            promptDigest: "",
            output: "",
            reasoning: "",
            tokenId: "",
            ms: 0,
            error: ""
        };
        // 2) 没有有效的超时登记：可能是没超时过、登记过期，或用户明确拒绝已被清除。
        if (record === void 0) {
            await waitReady();
            writeEvent({...base, status: SECOND_OPINION_STATUS.noTimeout, ms: Date.now() - startedAt});
            return outcome(SECOND_OPINION_STATUS.noTimeout, "", "", "", "", "no timed-out approval was recorded for this call; a user-denied call can never be re-approved");
        }
        // 3) 敏感目标绝不进入复核（用户本人确认是唯一通道）。
        if (record.sensitive) {
            await waitReady();
            writeEvent({
                ...base,
                status: SECOND_OPINION_STATUS.sensitive,
                toolArgs: record.argsJson,
                ms: Date.now() - startedAt
            });
            return outcome(SECOND_OPINION_STATUS.sensitive, "", "", "", "", "the target is a sensitive file: only the user can approve it");
        }
        // 4) 参数核对：agent 复述的参数必须与被拒绝的那次一致（抄错=不放行）。
        if (input.args !== void 0) {
            const fingerprint = stableArgsFingerprint(input.args);
            if (fingerprint === "" || fingerprint !== record.fingerprint) {
                await waitReady();
                writeEvent({
                    ...base,
                    status: SECOND_OPINION_STATUS.argsMismatch,
                    toolArgs: sanitizeArgsForAudit(input.args),
                    ms: Date.now() - startedAt
                });
                return outcome(SECOND_OPINION_STATUS.argsMismatch, "", "", "", "", "the supplied arguments differ from the denied call; retry with the original call's arguments");
            }
        }
        // 5) 模型路由（复用插件级通用模型配置；`auto` 跟随当前默认模型）。
        const modelRef = resolveTidyModel(options.model(), options.reasoningEffort(), deps.resolveDefaultModel());
        if (modelRef === void 0) {
            await waitReady();
            writeEvent({
                ...base,
                status: SECOND_OPINION_STATUS.noModel,
                toolArgs: record.argsJson,
                ms: Date.now() - startedAt
            });
            return outcome(SECOND_OPINION_STATUS.noModel, "", "", "", "", "no usable model: pick one for the tidy model or set a default model");
        }
        const modelLabel = `${modelRef.provider}::${modelRef.model}`;
        const prompt = buildSecondOpinionPrompt(record);
        const digest = createHash("sha256").update(`${prompt.system}\n${prompt.user}`).digest("hex").slice(0, 32);
        // 6) 调模型（内部超时 + 外部取消都按失败处理，fail-closed）。
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
        const forward = (): void => controller.abort();
        if (input.signal?.aborted === true) controller.abort();
        else input.signal?.addEventListener("abort", forward, {once: true});
        let output = "";
        try {
            output = await deps.askModel(modelRef, prompt.system, prompt.user, controller.signal);
        } catch (error) {
            clearTimeout(timer);
            input.signal?.removeEventListener("abort", forward);
            const detail = error instanceof Error ? error.message : String(error);
            await waitReady();
            writeEvent({
                ...base,
                status: SECOND_OPINION_STATUS.llmError,
                toolArgs: record.argsJson,
                model: modelLabel,
                promptSystem: prompt.system,
                promptUser: prompt.user,
                promptDigest: digest,
                output,
                ms: Date.now() - startedAt,
                error: detail.slice(0, 4096)
            });
            return outcome(SECOND_OPINION_STATUS.llmError, "", "", modelLabel, "", `second opinion call failed (fail-closed): ${detail}`);
        } finally {
            clearTimeout(timer);
            input.signal?.removeEventListener("abort", forward);
        }
        // 7) 严格解析：不可解析=不通过（绝不把模糊输出当放行）。
        const parsed = parseSecondOpinionOutput(output);
        if (parsed === void 0) {
            await waitReady();
            writeEvent({
                ...base,
                status: SECOND_OPINION_STATUS.invalidOutput,
                toolArgs: record.argsJson,
                model: modelLabel,
                promptSystem: prompt.system,
                promptUser: prompt.user,
                promptDigest: digest,
                output,
                ms: Date.now() - startedAt
            });
            return outcome(SECOND_OPINION_STATUS.invalidOutput, "", "", modelLabel, "", "the model's answer was not a usable verdict (treated as reject)");
        }
        const approved = parsed.verdict === "approve";
        const token = approved ? grantOne(input.rootId, input.tool, record.fingerprint, now) : "";
        await waitReady();
        writeEvent({
            ...base,
            status: approved ? SECOND_OPINION_STATUS.approved : SECOND_OPINION_STATUS.rejected,
            toolArgs: record.argsJson,
            verdict: parsed.verdict,
            model: modelLabel,
            promptSystem: prompt.system,
            promptUser: prompt.user,
            promptDigest: digest,
            output,
            reasoning: parsed.reason,
            tokenId: token,
            ms: Date.now() - startedAt
        });
        const message = approved
            ? `approved by the model (one-shot grant, retry the same call verbatim within 5 minutes): ${parsed.reason}`
            : `rejected by the model (treat as a denial; ask the user before retrying): ${parsed.reason}`;
        return outcome(approved ? SECOND_OPINION_STATUS.approved : SECOND_OPINION_STATUS.rejected, parsed.verdict, parsed.reason, modelLabel, token, message);
    };

    /** 发一枚一次性令牌（同指纹先删旧的，避免重复累积）。 */
    const grantOne = (rootId: string, tool: string, fingerprint: string, now: number): string => {
        pruneGrants(now);
        for (const [tokenId, grant] of grants) {
            if (grant.rootId === rootId && grant.tool === tool && grant.fingerprint === fingerprint) grants.delete(tokenId);
        }
        const tokenId = uuidv7();
        grants.set(tokenId, {rootId, tool, fingerprint, tokenId, expiresAt: now + TOKEN_TTL_MS});
        return tokenId;
    };

    return {
        remember(input) {
            const now = Date.now();
            pruneRejections(input.rootId, now);
            const fingerprint = stableArgsFingerprint(input.args);
            // 指纹算不出来（病态输入）就不登记：没有指纹的令牌等于放行范围失控。
            if (fingerprint === "") return;
            const record: RejectionRecord = {
                rootId: input.rootId,
                sessionId: input.sessionId,
                tool: input.tool,
                fingerprint,
                argsJson: sanitizeArgsForAudit(input.args),
                denyCause: input.denyCause,
                denyCode: input.denyCode,
                reason: input.reason,
                targets: JSON.stringify(input.targets.slice(0, 16)),
                sensitive: input.sensitive,
                at: now
            };
            const list = (rejections.get(input.rootId) ?? []).filter((item) => !(item.tool === record.tool && item.fingerprint === record.fingerprint));
            list.push(record);
            // 只留最近的若干条：登记是"待复核"的短期状态，不是审计（审计在 sqlite）。
            rejections.set(input.rootId, list.slice(-REJECTION_LIMIT));
        },
        forget(input) {
            const list = rejections.get(input.rootId);
            if (list === void 0) return;
            const kept = list.filter((item) => !(item.tool === input.tool && item.fingerprint === input.fingerprint));
            if (kept.length === 0) rejections.delete(input.rootId);
            else rejections.set(input.rootId, kept);
        },
        match(input) {
            const now = Date.now();
            pruneRejections(input.rootId, now);
            return (rejections.get(input.rootId) ?? []).filter((item) => item.tool === input.tool).at(-1);
        },
        grant(input) {
            return grantOne(input.rootId, input.tool, input.fingerprint, Date.now());
        },
        consume(input) {
            // 敏感面永不消费：模型无权替用户确认敏感文件（见模块头方向锁第 3 条）。
            if (input.sensitiveHit) return false;
            const now = Date.now();
            pruneGrants(now);
            for (const [tokenId, grant] of grants) {
                if (grant.rootId !== input.rootId || grant.tool !== input.tool || grant.fingerprint !== input.fingerprint) continue;
                // 原子消费：命中即删除，绝不重复放行。
                grants.delete(tokenId);
                return true;
            }
            return false;
        },
        review,
        rejectionCount() {
            let total = 0;
            for (const list of rejections.values()) total += list.length;
            return total;
        },
        tokenCount() {
            pruneGrants(Date.now());
            return grants.size;
        }
    };
}

/** 组装返回形状（各分支共用，避免字段漂移）。 */
function outcome(status: SecondOpinionStatus, verdict: string, reasoning: string, model: string, token: string, message: string): SecondOpinionOutcome {
    return {status, approved: status === SECOND_OPINION_STATUS.approved, verdict, reasoning, model, token, message};
}
