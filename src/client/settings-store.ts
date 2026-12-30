import {createSnapshotStore} from "./snapshot-store.ts";

/**
 * 基于 DSH 0.2 通道的 Workspace Only 状态控制器：持久化的开关/白名单
 * 走 `ctx.remote.settings`（插件 profile 条目的 Config 表单，
 * ns = "workspace-only"），会话档位与白名单管理走插件自己的
 * `workspaceOnly/*` Remote 端点。管理调用搭 Gateway 的公开一元 RPC
 *（`connection.rpc.call("/api", endpoint, { args })`）：第三方 namespace
 * 拿不到 `remote.<ns>` 访问器，除非自带生成的 client contribution。
 * store 接口保持不变，设置页与 composer 选择器仍是纯展示层。
 */

/** `ctx.remote.settings` 的最小形状（平台面，类型在未钉进 devDeps 的包里）。 */
export interface SettingsRemoteApi {
    describe(): Promise<unknown>;
    mutate(ns: string, ops: unknown, revision: number | undefined): Promise<unknown>;
}

/** `ctx.remote` 的最小形状（仅用到 settings 子面）。 */
export interface RemoteWithSettings {
    settings: SettingsRemoteApi;
}

/** `ctx.connection` 的最小形状（Gateway 公开一元 RPC）。 */
export interface GatewayConnection {
    rpc: {call(path: string, endpoint: string, payload: {args: Record<string, unknown>}): Promise<unknown>};
}

/** settings/describe 的响应（wire 形状：host 侧产出，读取处宽松判定）。 */
interface SettingsDescribeResponse {
    readonly namespaces?: ReadonlyArray<Record<string, unknown>> | undefined;
    readonly writable?: unknown;
}

/**
 * 任务 T39：学习层与插件级模型 Config 字段的展示形状。
 *
 * T49 起 `llmModel` / `llmReasoningEffort` 的语义明确为**插件级通用模型**：
 * 设置页把它们放在独立的「插件用模型」区块（不再嵌在「学习与自动整理」里），
 * 插件内所有需要大模型的功能（LLM 整理、T48 超时后的二次复核）都读这一份。
 *
 * **字段名刻意不改**：改名字会让老配置里的值变成孤儿键，必须写迁移与回退兜底
 * 才能不丢用户已选模型；本次需求只是"换位置 + 换显示名"，保持字段名即零迁移、
 * 零丢失。显示名与字段名的分离本来就是这个仓库的既有做法（`learn.model` 文案
 * 键 ↔ `llmModel` 字段）。
 */
export interface LearnConfigView {
    /** T40：学习结果自动审批总闸（关闭后继续学习、只是每次询问）。 */
    autoApproveFromHistory: boolean;
    llmAssist: boolean;
    /** 插件级通用模型（`"auto"` = 跟随当前模型，或 `"provider::model"`）。 */
    llmModel: string;
    /** 该模型的推理等级（`"default"` 或模型支持的档位名）。 */
    llmReasoningEffort: string;
    /**
     * T48：超时拒绝后允许 agent 请插件用模型二次复核（默认关）。
     *
     * 关闭时该工具既不进 agent 可见工具列表，也不写任何审计记录 —— 因此这是
     * 一个"彻底不存在"的开关，而不是"只是不生效"。
     */
    llmSecondOpinion: boolean;
}

/**
 * 任务 T45：LLM 整理产出的**组规则**展示形状。
 *
 * 旧版界面完全不展示这层产物，用户只能去翻 `learn.sqlite3` 才发现 19 条组里
 * 12 条是零样本垃圾、dir 全是 `*`。现在把它摆到设置页，可逐条删除。
 */
export interface LlmGroupRuleView {
    id: string;
    /** 三段 glob（空串=该维度不限）。 */
    tool: string;
    command: string;
    dir: string;
    sampleCount: number;
    allowCount: number;
    denyCount: number;
    active: boolean;
}

/** 任务 T57：用户主动删除的组规则（持久屏蔽）展示形状。 */
export interface LlmGroupRuleTombstoneView {
    id: string;
    /** 三段 glob（空串=该维度不限）。 */
    tool: string;
    command: string;
    dir: string;
    /** 删除时刻（毫秒时间戳）。 */
    deletedAt: number;
}

/** 一条「最近询问」记录的展示形状。 */
export interface RecentAskView {
    dir: string;
    toolName: string;
    at: number;
}

/** 一个会话档位条目的展示形状。 */
export interface SessionScopeView {
    id: string;
    rootId: string | undefined;
    cwd: string;
    scope: string;
}

/** 设置控制器的快照状态（展示层消费的形状）。 */
export interface SettingsState {
    status: "idle" | "loading" | "unavailable" | "saving" | "ready" | "error";
    error: string | null;
    writable: boolean;
    enabled: boolean;
    revision: number;
    always: unknown[];
    builtinAlways: string[];
    deny: string[];
    recent: RecentAskView[];
    sessions: SessionScopeView[];
    /** 任务 T16：Host 的 ask 截止时间，供卡片自毁兜底（丢失的 `askDone` 不能让过期卡片永远赖着）。 */
    dialogTimeoutMs: number;
    /** 任务 T39：学习层 Config 字段（可缺席=旧宿主/未加载，UI 取默认值）。 */
    learnConfig?: LearnConfigView;
    /** 任务 T45：LLM 整理产出的组规则（可缺席=旧宿主/未加载，UI 不渲染该区块）。 */
    llmGroupRules?: LlmGroupRuleView[];
    /** 任务 T57：用户主动删除的组规则（可缺席=旧宿主/未加载；入口计数按 0）。 */
    llmGroupRuleTombstones?: LlmGroupRuleTombstoneView[];
}

/** settings 的 namespace 视图（wire 形状，宽松读取）。 */
interface NamespaceViewLike {
    readonly ns?: unknown;
    readonly revision?: unknown;
    readonly value?: Record<string, unknown> | undefined;
}

/** `workspaceOnly/snapshot` 的响应（wire 形状，宽松读取）。 */
interface RemoteSnapshotLike {
    readonly always?: unknown;
    readonly builtinAlways?: unknown;
    readonly deny?: unknown;
    readonly recent?: unknown;
    readonly sessions?: unknown;
    readonly dialogTimeoutMs?: unknown;
}

/** 任务 T45：wire 边界上归一一组规则（宽松读取，畸形条目丢弃）。 */
function normalizeGroupRule(entry: unknown): LlmGroupRuleView | undefined {
    if (entry === null || typeof entry !== "object") return void 0;
    const raw = entry as {id?: unknown; matcher?: unknown; sampleCount?: unknown; allowCount?: unknown; denyCount?: unknown; active?: unknown};
    const matcher = (raw.matcher ?? {}) as {tool?: unknown; command?: unknown; dir?: unknown};
    if (typeof raw.id !== "string") return void 0;
    const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? value : 0;
    const segment = (value: unknown): string => typeof value === "string" ? value : "";
    return {
        id: raw.id,
        tool: segment(matcher.tool),
        command: segment(matcher.command),
        dir: segment(matcher.dir),
        sampleCount: count(raw.sampleCount),
        allowCount: count(raw.allowCount),
        denyCount: count(raw.denyCount),
        active: raw.active === true
    };
}

/** 任务 T57：wire 边界上归一一条被删除的组规则（宽松读取，畸形条目丢弃）。 */
function normalizeGroupRuleTombstone(entry: unknown): LlmGroupRuleTombstoneView | undefined {
    if (entry === null || typeof entry !== "object") return void 0;
    const raw = entry as {id?: unknown; matcher?: unknown; deletedAt?: unknown};
    const matcher = (raw.matcher ?? {}) as {tool?: unknown; command?: unknown; dir?: unknown};
    if (typeof raw.id !== "string") return void 0;
    const segment = (value: unknown): string => typeof value === "string" ? value : "";
    return {
        id: raw.id,
        tool: segment(matcher.tool),
        command: segment(matcher.command),
        dir: segment(matcher.dir),
        deletedAt: typeof raw.deletedAt === "number" && Number.isFinite(raw.deletedAt) ? raw.deletedAt : 0
    };
}

const WorkspaceOnlySettingsController = class {
    remote: RemoteWithSettings;
    connection: GatewayConnection;
    store = createSnapshotStore<SettingsState>({
        status: "idle",
        error: null,
        writable: false,
        enabled: false,
        revision: 0,
        always: [],
        builtinAlways: [],
        deny: [],
        recent: [],
        sessions: [],
        // 任务 T16：Host 的 ask 截止时间，供卡片自毁兜底
        //（丢失的 `askDone` 不能让过期卡片永远赖着）。
        dialogTimeoutMs: 120_000
    });
    generation = 0;
    view: NamespaceViewLike | undefined;

    constructor(remote: RemoteWithSettings, connection: GatewayConnection) {
        this.remote = remote;
        this.connection = connection;
    }

    unwrap(result: unknown): unknown {
        const envelope = (result ?? {}) as {ok?: unknown; error?: {message?: unknown} | undefined; value?: unknown};
        if (result === null || result === void 0 || envelope.ok !== true) throw new Error(String(envelope.error?.message ?? "remote call failed"));
        return envelope.value;
    }

    /** 经 Gateway RPC 调用一个 `workspaceOnly/<method>` 端点。 */
    call(method: string, args?: Record<string, unknown> | undefined): Promise<unknown> {
        return this.connection.rpc.call("/api", `workspaceOnly/${method}`, {args: args ?? {}});
    }

    async load(): Promise<void> {
        const generation = ++this.generation;
        this.store.update((state) => {
            state.status = "loading";
            state.error = null;
        });
        try {
            const response = this.unwrap(await this.remote.settings.describe()) as SettingsDescribeResponse;
            if (generation !== this.generation) return;
            const view = (response.namespaces ?? []).find((entry) => entry.ns === "workspace-only");
            if (view === void 0) {
                this.view = void 0;
                this.store.update((state) => {
                    state.status = "unavailable";
                    state.writable = false;
                    state.enabled = false;
                });
                return;
            }
            this.accept(view, response.writable === true);
            await this.refreshRemote();
        } catch (error) {
            if (generation !== this.generation) return;
            this.fail(error);
        }
    }

    /** 从插件的 Remote 服务拉取管理状态（白名单、最近询问、会话档位）。 */
    async refreshRemote(): Promise<void> {
        try {
            const snapshot = this.unwrap(await this.call("snapshot", {})) as RemoteSnapshotLike;
            this.store.update((state) => {
                // wire 边界：集合由 Host 侧产出，形状与 RecentAskView/SessionScopeView 一致，集中归一。
                state.always = Array.isArray(snapshot.always) ? snapshot.always : [];
                state.builtinAlways = Array.isArray(snapshot.builtinAlways) ? snapshot.builtinAlways as string[] : [];
                state.deny = Array.isArray(snapshot.deny) ? snapshot.deny as string[] : [];
                state.recent = Array.isArray(snapshot.recent) ? snapshot.recent as RecentAskView[] : [];
                state.sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions as SessionScopeView[] : [];
                if (Number.isSafeInteger(snapshot.dialogTimeoutMs) && (snapshot.dialogTimeoutMs as number) >= 1) state.dialogTimeoutMs = snapshot.dialogTimeoutMs as number;
            });
            await this.refreshLlmGroupRules();
            await this.refreshGroupRuleTombstones();
        } catch {
            // 没有管理服务的旧宿主保持仅设置页的 UI。
        }
    }

    /**
     * 任务 T45：拉取 LLM 整理产出的组规则。
     *
     * 与 `refreshRemote` 分开：旧宿主没有该端点，失败不该把整个管理面打成
     * 不可用（组规则是诊断信息，不是门禁状态）。
     */
    async refreshLlmGroupRules(): Promise<void> {
        try {
            const result = this.unwrap(await this.call("llmGroupRules", {})) as {rules?: unknown} | undefined;
            const raw = Array.isArray(result?.rules) ? result.rules : [];
            this.store.update((state) => {
                state.llmGroupRules = raw.map((entry) => normalizeGroupRule(entry)).filter((rule): rule is LlmGroupRuleView => rule !== void 0);
            });
        } catch {
            // 旧宿主/服务缺席：保持 undefined，UI 不渲染该区块。
        }
    }

    /**
     * 任务 T57：拉取用户主动删除的组规则（持久屏蔽列表）。
     *
     * 与组规则列表一样是诊断/管理信息：旧宿主没有该端点时失败静默，
     * 入口计数按 0、二级页面显示空态，不把整个设置面打成不可用。
     */
    async refreshGroupRuleTombstones(): Promise<void> {
        try {
            const result = this.unwrap(await this.call("llmGroupRuleTombstones", {})) as {tombstones?: unknown} | undefined;
            const raw = Array.isArray(result?.tombstones) ? result.tombstones : [];
            this.store.update((state) => {
                state.llmGroupRuleTombstones = raw.map((entry) => normalizeGroupRuleTombstone(entry))
                    .filter((tombstone): tombstone is LlmGroupRuleTombstoneView => tombstone !== void 0);
            });
        } catch {
            // 旧宿主/服务缺席：保持 undefined，入口计数按 0、二级页显示空态。
        }
    }

    async select(enabled: boolean): Promise<void> {
        const view = this.view;
        const state = this.store.getSnapshot();
        if (view === void 0 || !state.writable) return;
        const generation = ++this.generation;
        this.store.update((draft) => {
            draft.status = "saving";
            draft.error = null;
        });
        try {
            const next = this.unwrap(await this.remote.settings.mutate("workspace-only", [{
                op: "set",
                path: ["enabled"],
                value: enabled
            }], typeof view.revision === "number" ? view.revision : void 0)) as NamespaceViewLike | undefined;
            if (generation !== this.generation) return;
            // `settings/mutate` 返回刷新后的 namespace 视图。
            this.accept(next?.ns === "workspace-only" && next !== void 0 ? next : view, true);
        } catch (error) {
            if (generation !== this.generation) return;
            this.fail(error);
        }
    }

    /** 经插件服务持久化一条会话级白名单条目（询问卡片、会话页）。 */
    async allowAlways(dir: string, sessionId: string | undefined): Promise<void> {
        try {
            this.unwrap(await this.call("addAlways", {dir, sessionId}));
            await this.refreshRemote();
        } catch (error) {
            this.fail(error);
        }
    }

    /** 经插件服务持久化一条全局白名单条目（设置页）。 */
    async addGlobalAlways(dir: string): Promise<void> {
        try {
            this.unwrap(await this.call("addGlobalAlways", {dir}));
            await this.refreshRemote();
        } catch (error) {
            this.fail(error);
        }
    }

    async removeAlways(entry: unknown): Promise<void> {
        try {
            this.unwrap(await this.call("removeAlways", {entry}));
            await this.refreshRemote();
        } catch (error) {
            this.fail(error);
        }
    }

    /** 任务 T5：经插件服务持久化一条永不放行规则（写入 Config.deny）。 */
    async addDeny(entry: string): Promise<void> {
        try {
            this.unwrap(await this.call("addDeny", {entry}));
            await this.refreshRemote();
        } catch (error) {
            this.fail(error);
        }
    }

    async removeDeny(entry: string): Promise<void> {
        try {
            this.unwrap(await this.call("removeDeny", {entry}));
            await this.refreshRemote();
        } catch (error) {
            this.fail(error);
        }
    }

    async clearRecent(): Promise<void> {
        try {
            this.unwrap(await this.call("clearRecent", {}));
            await this.refreshRemote();
        } catch (error) {
            this.fail(error);
        }
    }

    /** 任务 D：设置某个会话的访问档位（workspace / outside-read / outside-write）。 */
    async setScope(sessionId: string, scope: string): Promise<void> {
        try {
            const result = this.unwrap(await this.call("setScope", {sessionId, scope})) as {scope?: unknown; rootId?: unknown} | undefined;
            // 乐观落地：Host 返回的 rootId/生效档位立即写进快照，事件/重拉到达前
            // 按钮回显就不会闪回旧档位（档位作用域是血缘根，全血缘同值）。
            if (result !== void 0 && typeof result.rootId === "string" && typeof result.scope === "string") {
                this.applyScope(result.rootId, result.scope);
            }
            await this.refreshRemote();
        } catch (error) {
            this.fail(error);
        }
    }

    /**
     * 跨窗口同步（档位）：把某个**血缘根**的新档位直接落到快照。
     *
     * 档位的作用域是血缘根（Host 侧 `session-state.ts` 的 `scopeKeyOf`），所以
     * 主代理与它所有子代理的条目必须一起改——任何窗口改档位后，Host 广播
     * `settings/document-updated` 的 `scopeChanged`，这里据此一次性更新，不等
     * 远端重拉（重拉仍在后台兜底）。
     */
    applyScope(rootId: string, scope: string): void {
        if (typeof rootId !== "string" || rootId === "" || typeof scope !== "string") return;
        this.store.update((state) => {
            const sessions = state.sessions ?? [];
            const next = sessions.map((entry) => entry.id === rootId || entry.rootId === rootId ? {...entry, scope} : entry);
            // 整替返回新数组：`update` 的浅草稿对数组不安全（AGENTS.md 契约）。
            state.sessions = next;
        });
    }

    /** 任务 T39：写回学习层 Config 字段（LLM 整理开关/模型/推理等级）。 */
    async setLearnConfig(fields: Record<string, unknown>): Promise<void> {
        const view = this.view;
        const state = this.store.getSnapshot();
        if (view === void 0 || !state.writable) return;
        const generation = ++this.generation;
        this.store.update((draft) => {
            draft.status = "saving";
            draft.error = null;
        });
        try {
            const ops = Object.entries(fields).map(([key, value]) => ({
                op: "set",
                path: [key],
                value
            }));
            const next = this.unwrap(await this.remote.settings.mutate("workspace-only", ops, typeof view.revision === "number" ? view.revision : void 0)) as NamespaceViewLike | undefined;
            if (generation !== this.generation) return;
            this.accept(next?.ns === "workspace-only" && next !== void 0 ? next : view, true);
        } catch (error) {
            if (generation !== this.generation) return;
            this.fail(error);
        }
    }

    /** 任务 T39：重置学习数据（learn.sqlite3 全部学习表清空、重新开始学习）。 */
    async resetLearnData(): Promise<unknown> {
        try {
            const result = this.unwrap(await this.call("resetLearnData", {}));
            await this.refreshRemote();
            return result;
        } catch (error) {
            this.fail(error);
            return void 0;
        }
    }

    /** 任务 T39：立即执行一轮 LLM 整理，返回运行摘要（TidyRunSummary 宽松形状）。 */
    async runLlmTidy(): Promise<unknown> {
        try {
            const result = this.unwrap(await this.call("runLlmTidy", {}));
            // 整理会重写组规则（含僵尸组清理），产物立即刷新给界面。
            await this.refreshLlmGroupRules();
            return result;
        } catch (error) {
            this.fail(error);
            return void 0;
        }
    }

    /** 任务 T45：删除一条组规则（该组不再提供先验与 deny 传染）。 */
    async removeLlmGroupRule(id: string): Promise<void> {
        try {
            this.unwrap(await this.call("removeLlmGroupRule", {id}));
            await Promise.all([this.refreshLlmGroupRules(), this.refreshGroupRuleTombstones()]);
        } catch (error) {
            this.fail(error);
        }
    }

    /**
     * 任务 T57：恢复一条被删除的组规则（后端解除屏蔽并按当前真实样本重建）。
     * 成功时用返回的最新两份列表一次更新；失败时不改列表，由调用方如实提示。
     */
    async restoreLlmGroupRule(id: string): Promise<{restored: boolean; rebuilt: boolean}> {
        try {
            const result = this.unwrap(await this.call("restoreLlmGroupRule", {id})) as {
                restored?: unknown;
                rebuilt?: unknown;
                rules?: unknown;
                tombstones?: unknown;
            } | undefined;
            const restored = result?.restored === true;
            const rebuilt = result?.rebuilt === true;
            if (restored) {
                const rules = Array.isArray(result?.rules) ? result.rules : [];
                const tombstones = Array.isArray(result?.tombstones) ? result.tombstones : [];
                this.store.update((state) => {
                    state.llmGroupRules = rules.map((entry) => normalizeGroupRule(entry))
                        .filter((rule): rule is LlmGroupRuleView => rule !== void 0);
                    state.llmGroupRuleTombstones = tombstones.map((entry) => normalizeGroupRuleTombstone(entry))
                        .filter((tombstone): tombstone is LlmGroupRuleTombstoneView => tombstone !== void 0);
                });
            }
            return {restored, rebuilt};
        } catch {
            return {restored: false, rebuilt: false};
        }
    }

    dispose(): void {
        this.generation += 1;
        this.view = void 0;
    }

    accept(view: NamespaceViewLike, writable: boolean): void {
        this.view = view;
        this.store.update((state) => {
            state.status = "ready";
            state.error = null;
            state.writable = writable;
            state.enabled = view.value?.enabled === true;
            state.learnConfig = {
                autoApproveFromHistory: view.value?.autoApproveFromHistory !== false,
                llmAssist: view.value?.llmAssist !== false,
                llmModel: typeof view.value?.llmModel === "string" ? view.value.llmModel as string : "auto",
                llmReasoningEffort: typeof view.value?.llmReasoningEffort === "string" ? view.value.llmReasoningEffort as string : "default",
                // T48：默认关闭（旧宿主缺字段也按关闭处理，与 host 侧 fail-closed 一致）。
                llmSecondOpinion: view.value?.llmSecondOpinion === true
            };
            state.revision = typeof view.revision === "number" ? view.revision : state.revision;
        });
    }

    fail(error: unknown): void {
        this.store.update((state) => {
            state.status = "error";
            state.error = error instanceof Error ? error.message : String(error);
        });
    }
};
export {WorkspaceOnlySettingsController};
