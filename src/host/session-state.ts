/**
 * 会话级插件状态：每会话的访问档位（任务 D，已修订为三档门禁：仅工作区内 / 工作区外只读 / 完全放开）
 * 以及三键门禁的审计轨迹（任务 B）。
 *
 * DSH 持久化约束（已对照随附的 0.2.1-rc.2 源码核实）：持久日志的读取路径会拒绝
 * 任何 `type` 不在 `KNOWN_SESSION_EVENT_TYPES` 内的事件，除非信封携带
 * `ignorable: true`，而 `Session.append()` 无法设置该标记。因此插件状态一律以
 * 可忽略的 `plugin:` 记录经 `appendPluginRecord()` 传递 —— 即文档记载的插件记录
 * 通道 —— 绝不用裸自定义事件类型。记录不进入模型可见表面，这对审计与开关状态
 * 正合适。
 *
 * 可靠性：写在两轮之间的 `plugin:` 记录在重载时可能被视为崩溃尾巴，因此实时值
 * 同时保存在进程内 map 中，并在下一个开放轮次内重新落盘（`ensureScopePersisted`），
 * 那里持久日志能可靠提交。丢记录会降级到安全一侧：门禁以最严档位重新生效。
 *
 * 记录兼容性：早期版本在同一记录类型上写 `{ enabled }`（布尔旁路开关）。
 * `foldScopeEntry` 仍读取它们 —— `enabled: true` 映射为 `outside-write`（完全放开），
 * `false` 映射为 `workspace`（仅工作区内）—— 这样已发布的会话升级后继续放行，
 * 而已加锁的会话依旧受限。
 *
 * 血缘根共享：档位的作用域是会话的**血缘根**（顶层主代理，见 `rootSessionIdOf`），
 * 而不是单个会话 id —— 主代理窗口与它所有子代理窗口读写同一个键，任一处修改
 * 即刻对整个血缘生效（不再有「创建时快照定格、之后父子各自独立」的语义）。
 * 档位记录只写在血缘根会话自己的日志上；子会话日志里遗留的旧定格记录
 * （`{ scope, inherited: true }`）不再参与读值，方向是收紧（以根为准）。
 * 血缘行走防环且有深度上限；任何无法解析的链路都降级到最严默认值
 * （fail-closed：宁可多问，绝不把别的会话的授权当成自己的）。
 */
// 0.2.3-alpha.3 起 `@deepseek-ai/dsh-session` 只留定义（不再是插件、不提供
// `ctx.sessions`）；`appendPluginRecord`/`pluginRecordOf` 随 Session 实现搬进
// `@deepseek-ai/dsh-session-store`（0.3.0-rc.1 核对）。类型面仍在 dsh-session。
import {appendPluginRecord, pluginRecordOf} from "@deepseek-ai/dsh-session-store";
import type {PluginRecordMap, PluginRecordType, Session, SessionSeq} from "@deepseek-ai/dsh-session";

/** 本插件拥有的插件记录类型（语法：`plugin:` + 小写斜杠分段）。 */
export const RECORD = {
    asked: "plugin:workspace-only/asked",
    decided: "plugin:workspace-only/decided",
    alwaysAdded: "plugin:workspace-only/always-added",
    bypass: "plugin:workspace-only/bypass"
} as const;

/**
 * 每会话访问档位。门禁在每次工作区外引用时读取它：
 * - `workspace`（仅工作区内，默认）：工作区外的读或写都要询问；
 * - `outside-read`（工作区外只读）：工作区外的读放行，工作区外的写仍要询问；
 * - `outside-write`（完全放开）：工作区外的读写都放行，不再询问。
 * 敏感文件询问（任务 T4）与 deny 规则（任务 T5）是正交的：两者在所有档位都会触发。
 */
export const SCOPE = {
    /** 仅工作区内 —— 最严默认值。 */
    workspace: "workspace",
    /** 工作区外只读 —— 工作区外读放行，写要询问。 */
    outsideRead: "outside-read",
    /** 完全放开 —— 工作区外访问放行，不再询问。 */
    outsideWrite: "outside-write"
} as const;

/** 生效档位值。 */
export type Scope = (typeof SCOPE)[keyof typeof SCOPE];

/** 所有可识别的档位值（未知输入回退到最严档位）。 */
const SCOPES: ReadonlySet<string> = new Set(Object.values(SCOPE));

/** 把任意用户/记录输入归一化为档位；未知一律取最严档位。 */
export function normalizeScope(value: unknown): Scope {
    return typeof value === "string" && SCOPES.has(value) ? (value as Scope) : SCOPE.workspace;
}

/** 档位记录的载荷：当前 `{ scope }`（含继承快照戳记）或旧版 `{ enabled }` 旁路形状。 */
export type ScopeRecordPayload =
    | {readonly scope: string; readonly inherited?: true}
    | {readonly enabled: boolean};

/** 一次门禁询问（ask）的审计载荷。 */
export interface AskAuditPayload {
    readonly toolName: string;
    readonly dir?: string | undefined;
    readonly reason?: string | undefined;
}

/** 一次裁决（decision）的审计载荷。 */
export interface DecisionAuditPayload {
    readonly toolName: string;
    readonly dir?: string | undefined;
    readonly channel: string;
    readonly choice: string;
    readonly label?: string | undefined;
    readonly ms: number;
    /** deny 细分原因（`user-denied`/`user-rejected`/`timeout`/`no-channel`/`cancelled`）。 */
    readonly denyCause?: string | undefined;
}

/** 「总是允许」写入的审计载荷（目录条目或敏感 pattern）。 */
export interface AlwaysAddedPayload {
    readonly dir: string;
    readonly toolName: string;
    readonly kind: "dir" | "pattern";
}

// 把四种记录载荷注册进官方 PluginRecordMap（声明合并）：`appendPluginRecord`
// 的写入类型由此精确化，记录形状的漂移在编译期报错。
declare module "@deepseek-ai/dsh-session" {
    interface PluginRecordMap {
        "plugin:workspace-only/asked": AskAuditPayload;
        "plugin:workspace-only/decided": DecisionAuditPayload;
        "plugin:workspace-only/always-added": AlwaysAddedPayload;
        "plugin:workspace-only/bypass": ScopeRecordPayload;
    }
}

/**
 * 会话档位的进程内权威值，按**血缘根 id** 索引（不是单个会话 id）——
 * 主代理及其全部子代理/fork 共用同一个键，因此任一处修改对整个血缘生效。
 */
const liveScope = new Map<string, Scope>();

/** 血缘解析器：由调用点（index）注入，把父会话 id 解析为 Session 对象。 */
export type ResolveParent = (id: string) => Session | null | undefined;

/** 尽力而为的审计追加；失败绝不会打断门禁本身。 */
export function recordEvent<K extends Extract<keyof PluginRecordMap, PluginRecordType>>(
    session: Session | undefined,
    type: K,
    data: NoInfer<PluginRecordMap[K]>
): SessionSeq | undefined {
    if (session === void 0) return undefined;
    try {
        return appendPluginRecord(session, type, data);
    } catch {
        return undefined;
    }
}

/**
 * 读取一个会话已记录的档位折叠值（最后一条记录胜出）。当该会话自己的日志里
 * 没有任何档位记录时返回 `undefined` —— 由调用方决定是否回落到最严默认值。
 *
 * 只对**血缘根会话**调用（见 {@link scopeKeyOf}）：子会话日志里遗留的旧定格
 * 记录（`{ scope, inherited: true }`）不再参与读值，方向是收紧（以根为准）。
 * 同时接受当前的 `{ scope }` 形状与旧版 `{ enabled }` 旁路形状。
 */
function foldScopeEntry(session: Session): Scope | undefined {
    try {
        const events = session.snapshotEvents();
        for (let index = events.length - 1; index >= 0; index -= 1) {
            const record = pluginRecordOf(events[index]);
            if (record === void 0 || record.type !== RECORD.bypass) continue;
            // 记录载荷是自家写的 JSON（旧版本形态也在），读取保持宽松。
            const data = record.data as {scope?: unknown; enabled?: unknown} | undefined;
            if (typeof data?.scope === "string") return normalizeScope(data.scope);
            // 旧版布尔旁路：released = 完全放开，engaged = 仅工作区内。
            return data?.enabled === true ? SCOPE.outsideWrite : SCOPE.workspace;
        }
    } catch {
        // 读不出来的会话按无记录处理（fail-safe）。
    }
    return void 0;
}

/** 血缘行走的深度上限；超过后停在最后解析成功的节点（收紧方向）。 */
const INHERIT_MAX_DEPTH = 32;

/**
 * 档位的作用域键：会话对象的**血缘根 id**（顶层主代理），解析不到血缘时退回
 * 会话自身 id（收紧方向）。裸会话 id 视为已归一的键、原样使用。
 */
export function scopeKeyOf(sessionOrId: Session | string | null | undefined, resolveParent?: ResolveParent): string | undefined {
    if (sessionOrId === void 0 || sessionOrId === null) return void 0;
    if (typeof sessionOrId === "string") return sessionOrId;
    return rootSessionIdOf(sessionOrId, resolveParent) ?? sessionOrId.id;
}

/**
 * 取血缘根的 Session 对象（用于把档位记录写进根的日志）。根就是会话自身时
 * 直接返回；否则经解析器取根对象，解析失败返回 `undefined`（只写实时值，
 * 由根的下一个开放轮次里的 {@link ensureScopePersisted} 补写）。
 */
function rootSessionOf(session: Session, resolveParent: ResolveParent | undefined, rootId: string): Session | undefined {
    if (rootId === session.id) return session;
    if (typeof resolveParent !== "function") return void 0;
    try {
        return resolveParent(rootId) ?? void 0;
    } catch {
        return void 0;
    }
}

/**
 * 一个会话的生效档位（作用域是整个血缘）：进程内实时值 → 血缘根会话的记录 →
 * 最严默认值。`liveScope` 以血缘根 id 为键，所以主代理与所有子代理读写的是
 * 同一个值，任一处修改立刻对整个血缘生效。
 */
function scopeOf(session: Session, resolveParent: ResolveParent | undefined): Scope {
    const rootId = scopeKeyOf(session, resolveParent) ?? session.id;
    const live = liveScope.get(rootId);
    if (live !== void 0) return live;
    const rootSession = rootSessionOf(session, resolveParent, rootId);
    const folded = rootSession === void 0 ? void 0 : foldScopeEntry(rootSession);
    const resolved = folded ?? SCOPE.workspace;
    liveScope.set(rootId, resolved);
    return resolved;
}

/**
 * T20：会话的血缘根 id（顶层主会话）。会话级白名单条目绑在血缘根上——
 * 主会话及其所有子代理/fork 共享一批条目，不同主会话（哪怕同一工作区根）
 * 互相隔离。沿 `header.parentSession` 向上走链，防环（`visited`）与深度上限
 * 与 {@link scopeOf} 同款。链断（父不可解析）、成环或解析器缺席时停在最后
 * 解析成功的节点——退回会话自身 id 是收紧方向：宁可多问一次，也绝不把别的
 * 会话授权当成自己的。裸会话 id（无 header）没有血缘，按自身 id 处理。
 */
export function rootSessionIdOf(session: Session | string | null | undefined, resolveParent?: ResolveParent): string | undefined {
    if (session === void 0 || session === null) return void 0;
    if (typeof session === "string") return session;
    const visited = new Set([session.id]);
    let current: Session = session;
    for (let depth = 0; depth < INHERIT_MAX_DEPTH; depth += 1) {
        const parentId = current.header?.parentSession;
        if (typeof parentId !== "string" || parentId === "" || visited.has(parentId)) break;
        if (typeof resolveParent !== "function") break;
        visited.add(parentId);
        let parent: Session | null | undefined;
        try {
            parent = resolveParent(parentId);
        } catch {
            parent = void 0;
        }
        if (parent === void 0 || parent === null) break;
        current = parent;
    }
    return current.id;
}

/**
 * 生效的会话档位（作用域是**整个血缘**，主代理与所有子代理同值）。
 * 接受 Session 对象（含血缘行走）或裸会话 id（视为已归一的血缘根键，只查实时值）。
 */
export function sessionScope(sessionOrId: Session | string | null | undefined, resolveParent?: ResolveParent): Scope {
    if (sessionOrId === void 0 || sessionOrId === null) return SCOPE.workspace;
    if (typeof sessionOrId === "string") {
        const live = liveScope.get(sessionOrId);
        return live === void 0 ? SCOPE.workspace : live;
    }
    return scopeOf(sessionOrId, resolveParent);
}

/**
 * 设置会话的访问档位并以插件记录持久化。作用域是**血缘根**：主代理窗口与
 * 任一子代理窗口调这个函数，改的都是同一条记录、同一个实时值（所有窗口立即
 * 看到同一档位）。
 *
 * 接受 Session 对象或裸会话 id；记录写进血缘根会话自己的日志。根解析不到
 * 会话对象时只写实时值，由根的下一个开放轮次里的 {@link ensureScopePersisted}
 * 补写（绝不把记录写到别的会话上）。
 *
 * @returns 实际生效的档位（供调用方广播/回显）。
 */
export function setSessionScope(sessionOrId: Session | string | null | undefined, scope: unknown, resolveParent?: ResolveParent): Scope {
    if (sessionOrId === void 0 || sessionOrId === null) return SCOPE.workspace;
    const session = typeof sessionOrId === "string" ? void 0 : sessionOrId;
    const rootId = scopeKeyOf(sessionOrId, resolveParent) ?? (session === void 0 ? String(sessionOrId) : session.id);
    const next = normalizeScope(scope);
    liveScope.set(rootId, next);
    const rootSession = session === void 0 ? void 0 : rootSessionOf(session, resolveParent, rootId);
    if (rootSession !== void 0) recordEvent(rootSession, RECORD.bypass, {scope: next});
    return next;
}

/**
 * 对尚未落进持久日志的实时档位重新落盘。在门禁内（开放轮次中）调用，这样即使
 * 变更发生在两轮之间，UI 切换的档位也能在重启后存活。
 *
 * 只看血缘根：子会话的 turn 也会把根的实时值补写进**根**的日志（记录只写根）。
 */
export function ensureScopePersisted(session: Session | undefined, resolveParent?: ResolveParent): void {
    if (session === void 0) return;
    const rootId = scopeKeyOf(session, resolveParent) ?? session.id;
    const live = liveScope.get(rootId);
    if (live === void 0) return;
    const rootSession = rootSessionOf(session, resolveParent, rootId);
    if (rootSession === void 0) return;
    // 这里无记录按最严默认值处理（写入时机与之前一致）：只有实时值与持久化
    // 折叠值不同才重新落盘。
    const folded = foldScopeEntry(rootSession) ?? SCOPE.workspace;
    if (folded === live) return;
    recordEvent(rootSession, RECORD.bypass, {scope: live});
}

/** 单次门禁 ask 的审计事件对，以及 always-added 轨迹（任务 B）。 */
export function recordAsk(session: Session | undefined, payload: AskAuditPayload): void {
    recordEvent(session, RECORD.asked, payload);
}

export function recordDecision(session: Session | undefined, payload: DecisionAuditPayload): void {
    recordEvent(session, RECORD.decided, payload);
}

export function recordAlwaysAdded(session: Session | undefined, payload: AlwaysAddedPayload): void {
    recordEvent(session, RECORD.alwaysAdded, payload);
}
