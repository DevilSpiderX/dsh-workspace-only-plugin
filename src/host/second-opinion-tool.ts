/**
 * 二次审批工具（T48）：`workspace_only_second_opinion`。
 *
 * 工具名沿用项目的 `workspace_only_` 前缀（与 `/wo-allow` 的 `wo` 简写同一族，
 * 但工具面对模型、需要可读，因此用完整前缀）。
 *
 * 为什么手写 definition 形状而不是 `defineTool`：`@deepseek-ai/dsh-tools` 是宿主
 * 提供的平台包、刻意不进本插件（同 `remote-service.ts` 不 import
 * `dsh-typert-protocol` 的理由——缺该包的 composition 上本插件仍要能加载）。
 * 这里按字面复刻 `ToolDefinition` 用到的最小面：`name` / `description` /
 * `parameters` / `output{schema,render}` / `execute`。宿主 `ctx.tools.register()`
 * 只校验这几个字段与 `output` 的形状（见 dsh-tools 的 `register()`）。
 *
 * 两条硬约束（验收项 1）：
 * 1. **开关关闭时工具不得出现在 agent 可见的工具列表里** —— 由装配层按开关
 *    **动态注册/撤销**承担（`index.ts` 的 `syncSecondOpinionTool`）：0.3.0-rc.1 的
 *    `ctx.tools.register(tool)` 是单参、注册期 `when` 条件已移除，所以可见性
 *    用「是否注册」表达；多传的第二参会被静默忽略，别再改回 `{when}`。
 * 2. **即使代码内部直接调用 `execute()`，也必须立即 return** —— 因此这里是
 *    `execute` 的第一条语句判断开关，早于任何 LLM 请求与任何 sqlite 写入。
 */
import type {SecondOpinionOutcome, SecondOpinionService} from "./second-opinion.ts";

/** 工具名（agent 可见的稳定契约）。 */
export const SECOND_OPINION_TOOL = "workspace_only_second_opinion";

/** 宿主 `ToolDefinition` 的最小形状（按字面复刻，不 import `dsh-tools`）。 */
export interface SecondOpinionToolDefinition {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    readonly output: {
        readonly schema: Record<string, unknown>;
        render(args: unknown, value: unknown): Array<{type: "text"; text: string}>;
    };
    execute(args: unknown, exec: SecondOpinionToolRunContext): Promise<unknown>;
    /** 纯读行为：同批次内的其他调用不受影响（不共享可变状态时才算安全）。 */
    isConcurrencySafe?(args: unknown): boolean;
}

/** `ToolRunContext` 用到的最小面（会话、取消信号）。 */
export interface SecondOpinionToolRunContext {
    readonly signal?: AbortSignal | undefined;
    readonly agent?: {readonly session?: {readonly id?: unknown} | undefined} | undefined;
}

/** 装配依赖：开关读取、复核服务、会话血缘根解析。 */
export interface SecondOpinionToolDeps {
    /** 功能开关（`Config.llmSecondOpinion` ∧ 主开关 `enabled`）。 */
    readonly enabled: () => boolean;
    readonly service: SecondOpinionService;
    /** 会话 id → 血缘根 id（白名单与令牌的作用域；解析不到返回空串）。 */
    readonly resolveRoot: (session: {readonly id?: unknown} | undefined) => string;
}

/** 工具参数（宽松读取；语义校验在 execute 里做）。 */
interface ToolArgs {
    readonly tool?: unknown;
    readonly arguments?: unknown;
    readonly deny_code?: unknown;
    readonly session_id?: unknown;
}

/**
 * 构造工具定义。
 *
 * @param deps - 开关、服务与会话解析。
 * @returns 可直接交给 `ctx.tools.register()` 的定义。
 */
export function createSecondOpinionTool(deps: SecondOpinionToolDeps): SecondOpinionToolDefinition {
    return {
        name: SECOND_OPINION_TOOL,
        description: [
            "Request a model second opinion after a Workspace Only three-choice approval TIMED OUT (the denial carries code `workspace-only/timeout`).",
            "Use it only when the previous call was denied by timeout, never when the user chose deny (`workspace-only/user-denied` / `workspace-only/user-rejected`) — a user denial can never be overturned.",
            "On approval the same call may be retried verbatim ONCE, within 5 minutes; the model reviews exactly that call, and sensitive files are always excluded.",
            "Pass the denied tool name plus its arguments (omit `arguments` to reuse the denied call as recorded)."
        ].join(" "),
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                tool: {
                    type: "string",
                    description: "Name of the tool whose approval timed out (e.g. `read`, `pwsh`, `write`)."
                },
                arguments: {
                    type: "object",
                    additionalProperties: true,
                    description: "Arguments of the denied call. Omit to reuse the arguments recorded at denial time."
                },
                deny_code: {
                    type: "string",
                    description: "The `info.code` you received on the denial (e.g. `workspace-only/timeout`); recorded for traceability only."
                }
            },
            required: ["tool"]
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: true,
                properties: {
                    status: {type: "string"},
                    approved: {type: "boolean"},
                    verdict: {type: "string"},
                    reasoning: {type: "string"},
                    model: {type: "string"},
                    token: {type: "string"},
                    message: {type: "string"}
                }
            },
            render: (_args: unknown, value: unknown): Array<{type: "text"; text: string}> => [
                {type: "text", text: summaryOf(value)}
            ]
        },
        isConcurrencySafe: () => false,
        /**
         * 执行面。**第一条语句就是开关判断**（验收项 1：直接调用也必须立即 return，
         * 零 LLM、零写库）。开关判断通过后，一切由 `service.review()` 兜住（它自己
         * 也会再查一次开关，防装配层与工具层漂移）。
         */
        async execute(rawArgs: unknown, exec: SecondOpinionToolRunContext): Promise<unknown> {
            if (deps.enabled() !== true) {
                return disabledOutcome();
            }
            const args = (rawArgs !== null && typeof rawArgs === "object" ? rawArgs : {}) as ToolArgs;
            const tool = typeof args.tool === "string" ? args.tool.trim() : "";
            if (tool === "") {
                return failureOutcome("`tool` is required: pass the denied tool's name");
            }
            const sessionId = typeof args.session_id === "string" && args.session_id !== ""
                ? args.session_id
                : typeof exec.agent?.session?.id === "string" ? exec.agent.session.id : "";
            const rootId = deps.resolveRoot(exec.agent?.session) || sessionId;
            const result = await deps.service.review({
                tool,
                ...args.arguments === void 0 ? {} : {args: args.arguments},
                ...typeof args.deny_code === "string" ? {denyCode: args.deny_code} : {},
                sessionId,
                rootId,
                signal: exec.signal
            });
            return result;
        }
    };
}

/** 开关关闭时的返回（**不落库**：连"被关掉"这件事也不记，见验收项 1）。 */
export function disabledOutcome(): SecondOpinionOutcome {
    return {
        status: "disabled",
        approved: false,
        verdict: "",
        reasoning: "",
        model: "",
        token: "",
        message: "the second-opinion feature is switched off"
    };
}

/** 参数不完整时的返回（不发起 LLM：缺工具名根本无从复核）。 */
function failureOutcome(message: string): SecondOpinionOutcome {
    return {status: "args-mismatch", approved: false, verdict: "", reasoning: "", model: "", token: "", message};
}

/** 工具输出的可读摘要（模型面只有这段文本，字段另在 canonical value 里）。 */
function summaryOf(value: unknown): string {
    if (value === null || typeof value !== "object") return "second opinion: no verdict";
    const record = value as {status?: unknown; approved?: unknown; reasoning?: unknown; message?: unknown};
    const status = typeof record.status === "string" ? record.status : "unknown";
    const approved = record.approved === true;
    const head = approved ? `second opinion: APPROVED (${status})` : `second opinion: NOT APPROVED (${status})`;
    const reasoning = typeof record.reasoning === "string" && record.reasoning !== "" ? record.reasoning : "";
    const detail = typeof record.message === "string" && record.message !== "" ? record.message : "";
    const tail = reasoning !== "" ? reasoning : detail;
    return tail === "" ? head : `${head} — ${tail}`;
}
