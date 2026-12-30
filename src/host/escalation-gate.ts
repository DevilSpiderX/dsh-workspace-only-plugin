/**
 * 沙箱升权门禁判定（T55，dsh 0.4.0-rc.2 适配）。
 *
 * 插件只有在「官方升权审批保证会弹窗」时才跳过自己的三键门禁（任务 T1）：
 * `sandbox_permissions` 在闭合目标枚举内、`justification` 非空，且目标**严格宽于
 * 本次调用的有效沙箱模式**。判错方向永远是**不跳过**（调用方继续走本插件的
 * `tools/pre-execute` 门禁），所以服务缺席/异常/未知档位一律返回 false。
 *
 * 0.4 的关键语义变化：有效模式不再只看会话 standing mode。PTC（`run_code`）可以把
 * 外层已批准的升级登记到执行令牌（`sandboxPolicy.registerExecutionMode`），内层工具
 * 调用经 `exec.parent.token` 继承该升级（bash / pwsh / 文件工具与 PTC 自身都按
 * `sandboxPolicy.resolve({session, parent})` 解析）。此时若内层再带一个「不宽于继承
 * 后有效模式」的 `sandbox_permissions`，`approveEscalation` 会**零弹窗**直接放行——
 * 插件若仍拿会话 standing mode 比较，会误以为「官方必然弹窗」而静默放过本门禁。
 * 所以判定必须与平台同源：把 `exec.parent?.token` 传给 `resolve`，算出本次调用
 * 真正的有效档位。
 *
 * 0.3 没有 `parent` 概念、`resolve({session})` 也没有 `parent` 入参：`parentToken`
 * 此时为 undefined，不放进请求对象，行为与旧版完全一致。
 */
import type {Session} from "@deepseek-ai/dsh-session";

/** 升权目标模式的闭合枚举（`@deepseek-ai/dsh-sandbox` 的 `ESCALATION_TARGETS` 最小复刻）。 */
export const ESCALATION_TARGETS: ReadonlySet<string> = new Set(["workspace-write", "danger-full-access"]);

/** 严格更宽档位阶梯（`@deepseek-ai/dsh-sandbox` 的 `WIDER_MODES` 最小复刻）。 */
export const WIDER_MODES: Readonly<Record<string, readonly string[]>> = {
    "read-only": ["workspace-write", "danger-full-access"],
    "workspace-write": ["danger-full-access"]
};

/** 平台合法档位集合；未知档位按「不能确定」处理（返回 false，不跳过门禁）。 */
const KNOWN_MODES: ReadonlySet<string> = new Set(["read-only", "workspace-write", "danger-full-access"]);

/**
 * `sandboxPolicy.resolve` 的最小形状。0.4.0-rc.2 的入参多了可选的执行树父令牌
 * `parent`（`SandboxPolicyRequest.parent`），旧宿主没有这个字段——多了会忽略。
 */
export interface SandboxPolicyLike {
    resolve?: (request: {session?: Session; parent?: symbol}) => {mode?: unknown} | undefined;
}

/**
 * 本次调用的**有效**沙箱模式：0.4 起由平台按
 * `request.mode ?? parentMode ?? session standing ?? default` 解析。
 * 插件不传 `mode`（那是调用方参数）；会话与父令牌原样转交，与执行侧同一口径。
 *
 * @param policy - `ctx.get("sandboxPolicy")`；缺席/异常返回 undefined。
 * @param session - 当前调用所属会话（可缺席的 agentless 调用）。
 * @param parentToken - `exec.parent?.token`；只有真正的 symbol 才转交，畸形值忽略。
 * @returns 已知档位字符串；无法确定时返回 undefined（调用方必须不跳过门禁）。
 */
export function effectiveSandboxModeOf(
    policy: SandboxPolicyLike | undefined,
    session: Session | undefined,
    parentToken?: unknown
): string | undefined {
    try {
        if (policy === undefined || typeof policy.resolve !== "function") return void 0;
        const request: {session?: Session; parent?: symbol} = {};
        if (session !== void 0) request.session = session;
        // 0.4 之前 exec 没有 parent；即使有人塞进非 symbol，也绝不伪造父令牌。
        if (typeof parentToken === "symbol") request.parent = parentToken;
        const mode = policy.resolve(request)?.mode;
        return typeof mode === "string" && KNOWN_MODES.has(mode) ? mode : void 0;
    } catch {
        return void 0;
    }
}

/**
 * 官方升权流程是否保证为这次调用弹出它自己的确认；true 时本插件才可以跳过三键门禁。
 *
 * 与 `approveEscalation` 的首行判断对齐：`mode === effectiveMode` 或目标更窄时是
 * 零弹窗的 no-op，不能跳；**严格宽于有效模式**才会进入官方审批。
 *
 * @param policy - `ctx.get("sandboxPolicy")`。
 * @param session - 当前调用所属会话。
 * @param args - 工具参数；只读 `sandbox_permissions` 与 `justification` 两个字段。
 * @param parentToken - `exec.parent?.token`（0.4 嵌套调用继承父级升权）。
 */
export function isGuaranteedEscalationPrompt(
    policy: SandboxPolicyLike | undefined,
    session: Session | undefined,
    args: Readonly<Record<string, unknown>>,
    parentToken?: unknown
): boolean {
    const requested = args.sandbox_permissions;
    if (typeof requested !== "string" || !ESCALATION_TARGETS.has(requested)) return false;
    const justification = args.justification;
    if (typeof justification !== "string" || justification.trim() === "") return false;
    const effective = effectiveSandboxModeOf(policy, session, parentToken);
    if (effective === void 0) return false;
    return (WIDER_MODES[effective] ?? []).includes(requested);
}
