import {createSnapshotStore} from "./snapshot-store.ts";
import {installStyles} from "./styles.ts";
import {en, zh} from "./locales.ts";
import {WorkspaceOnlySettingsController} from "./settings-store.ts";
import type {GatewayConnection, RemoteWithSettings, SettingsState} from "./settings-store.ts";
import {WorkspaceOnlySection} from "./WorkspaceOnlySection.tsx";
import {WorkspaceOnlyPluginSettings} from "./WorkspaceOnlyPluginSettings.tsx";
import {WorkspaceOnlyScopeSelect} from "./WorkspaceOnlyScopeSelect.tsx";
import {WorkspaceOnlyWhitelistView} from "./WorkspaceOnlyWhitelistView.tsx";
import {WorkspaceOnlyAskCard} from "./WorkspaceOnlyAskCard.tsx";
import {WorkspaceOnlyPendingBadge} from "./pending-notice.tsx";
import type {PendingAskView, SubagentAddressLike, TranslateFn} from "./shared.ts";

const inject = ["connection", "slots", "locale", "remote", "remote.settings", "remote.session", "uiSession", "sessions", "uiWorkspace"];
/** 任务 T16：在 Host 对话框超时之上再加一段宽限，作为卡片自毁兜底。 */
const SELF_DESTRUCT_GRACE_MS = 15_000;

/** ask 载荷的 wire 形状（`settings/document-updated` 的 `ask` 部分，字段未校验）。 */
interface AskWire {
    readonly requestId?: unknown;
    readonly sessionId?: unknown;
    readonly parentSessionId?: unknown;
    readonly toolName?: unknown;
    readonly reason?: unknown;
    readonly dir?: unknown;
    readonly sensitive?: unknown;
    // T29：Host 的裁决超时（毫秒），卡片倒计时的初值。
    readonly dialogTimeoutMs?: unknown;
}

/** 平台 pending interaction 的最小契约（`registerPendingInteraction` 入参）。 */
interface PendingInteractionLike {
    key: string;
    kind: string;
    source: string;
    /** 0.3.0-rc.1 的 `SessionPendingInteractionBase.sessionId` 是必需的 `SessionId`。 */
    sessionId: string;
    requestId?: string | undefined;
    toolName?: string | undefined;
    reason?: string | undefined;
    dir?: string | undefined;
    /** T29：透传给卡片渲染倒计时（纯展示）。 */
    dialogTimeoutMs?: number | undefined;
    result: Promise<unknown>;
    answerable: boolean;
    answer(choice: string): Promise<unknown>;
}

/** 槽位注册条目的最小契约（多态 entry，未用到的键自由携带）。 */
interface SlotEntry {
    name: string;
    id?: string | undefined;
    order?: number | undefined;
    priority?: number | undefined;
    locale?: string | undefined;
    label?: (() => string) | undefined;
    select?: ((input: {sessionId?: unknown; pendingInteraction?: {source?: unknown} | undefined}) => unknown) | undefined;
    inject?: ((sessionId?: string) => Record<string, unknown>) | undefined;
    [key: string]: unknown;
}

/** client ctx 的最小结构面（平台注入的服务，类型在未钉进 devDeps 的包里，按用到的面收窄）。 */
export interface ClientContext {
    connection: GatewayConnection;
    slots: {
        inject(name: string, register: () => unknown): unknown;
        register(entry: SlotEntry, component: unknown): unknown;
    };
    locale: {
        register(name: string, dictionaries: {zh: unknown; en: unknown}): unknown;
        bind(name: string): TranslateFn;
    };
    remote: RemoteWithSettings & {
        $on(event: string, listener: (ns: string, extra: DocumentUpdatedExtra | undefined) => void): () => void;
    };
    /**
     * cordis 的「无 inject 要求」服务读取（`reflect.ts`）：服务缺失返回 `undefined`。
     * 用于**可选**命名空间（`remote.models` 只在 0.3+ 存在）——直接读 `remote` 的
     * `models` 属性会抛 `cannot get property "models" without inject`。
     */
    get?(name: string): unknown;
    uiSession: {
        registerPendingInteraction(precedence: (interaction: {readonly source?: unknown} | undefined) => number): (interaction: PendingInteractionLike, onRemove: () => unknown) => () => void;
    };
    sessions?: {
        subagentAddress?(childSessionId: string): SubagentAddressLike | undefined;
    } | undefined;
    uiWorkspace: {
        openSession(target: string | SubagentAddressLike): unknown;
    };
    effect(execute: () => unknown, label?: string): unknown;
}

/** `settings/document-updated` 的额外载荷（ask / askDone / 档位与白名单跨窗口同步）。 */
interface DocumentUpdatedExtra {
    readonly ask?: AskWire | undefined;
    readonly askDone?: {readonly requestId?: unknown} | undefined;
    /**
     * 档位变更广播（Host 在 `setScope` 落库后发出）。档位作用域是血缘根，
     * 所有窗口据此把该血缘下全部会话条目的档位一次改到位。
     */
    readonly scopeChanged?: {readonly rootId?: unknown; readonly scope?: unknown} | undefined;
    /** 白名单条目增删广播（会话级与全局），触发管理快照重拉。 */
    readonly listsChanged?: unknown;
}

function apply(ctx: ClientContext): void {
    installStyles(document);
    const controller = new WorkspaceOnlySettingsController(ctx.remote, ctx.connection);
    const load = () => controller.load();
    const select = (enabled: boolean) => controller.select(enabled);
    // 任务 T39：模型目录取自平台的模型命名空间（与输入框模型下拉同一来源）。
    // 0.3.0-rc.1 起目录端点从 `remote.session.modelCatalog()` 迁到
    // `models` 命名空间的 `catalog()`（`models-remote` 升级条目）。
    //
    // **必须经 `ctx.get()` 取，绝不可直接读 `remote` 的 `models` 属性**：cordis 的
    // ctx 对**未在 `inject` 里声明**的属性访问会直接抛
    // `cannot get property "..." without inject`（`reflect.ts` 的 proxy get），
    // 而这个异常恰好被设置卡的 `try/catch` 吃掉，症状是
    // 「模型列表加载失败，暂时只能跟随当前模型」。
    // 又不能在 `inject` 里加 `"remote.models"`——旧宿主（0.2.x）没有该服务，
    // 声明后整个客户端插件会因缺依赖不激活。`ctx.get()` 是无 inject 要求的读取，
    // 缺失返回 undefined，因此新旧宿主都能安全走「谁在就用谁」。
    const modelCatalog = (): Promise<unknown> => {
        const models = ctx.get?.("remote.models") as {catalog?: () => Promise<unknown>} | undefined;
        if (typeof models?.catalog === "function") return models.catalog();
        // 旧宿主（0.2.x）的目录端点同样经 ctx.get（不依赖 inject 声明）。
        const session = ctx.get?.("remote.session") as {modelCatalog?: () => Promise<unknown>} | undefined;
        if (typeof session?.modelCatalog === "function") return session.modelCatalog();
        return Promise.resolve(void 0);
    };
    const injected = () => ({
        hooks: {workspaceOnly: controller.store},
        load,
        select,
        addGlobalAlways: (dir: string) => controller.addGlobalAlways(dir),
        removeAlways: (entry: string) => controller.removeAlways(entry),
        addDeny: (entry: string) => controller.addDeny(entry),
        removeDeny: (entry: string) => controller.removeDeny(entry),
        clearRecent: () => controller.clearRecent(),
        setScope: (sessionId: string, scope: string) => controller.setScope(sessionId, scope),
        setLearnConfig: (fields: Record<string, unknown>) => controller.setLearnConfig(fields),
        resetLearnData: () => controller.resetLearnData(),
        runLlmTidy: () => controller.runLlmTidy(),
        removeLlmGroupRule: (id: string) => controller.removeLlmGroupRule(id),
        restoreLlmGroupRule: (id: string) => controller.restoreLlmGroupRule(id),
        refreshGroupRuleTombstones: () => controller.refreshGroupRuleTombstones(),
        modelCatalog
    });
    ctx.effect(() => ctx.locale.register("settings.workspaceOnly", {
        zh,
        en
    }), "workspace-only: settings dictionaries");
    const t = ctx.locale.bind("settings.workspaceOnly");
    // Workspace Only 的设置放在独立的设置页上（一个 `settings.section` 导航项），
    // 而不是塞进 `settings.general.item` 行——卡片太高，放不进「通用」列。
    // 内容不变；导航标签是 thunk，语言切换时会重新读取。
    ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section",
        id: "workspace-only",
        order: 25,
        locale: "settings.workspaceOnly",
        label: () => t("title"),
        inject: injected
    }, WorkspaceOnlySection));
    // T56：0.4.0-rc.2 的 bundle 详情页在 Settings tab 提供 `plugins.bundle.settings`
    //（list/root，owner props 带 subject），在插件自有配置之后、组件行之前渲染。
    // 本 bundle 的 row 与 package 同名，现有 `settings.section` 不会被自动归属到
    // bundle 页，所以这里显式挂同一个设置页；wrapper 只认本 bundle 的 subject，
    // 其他插件页返回 null。0.3 宿主没有这个槽位，`slots.inject()` 会等待、不抛错。
    ctx.slots.inject("plugins.bundle.settings", () => ctx.slots.register({
        name: "plugins.bundle.settings",
        id: "workspace-only",
        order: 0,
        inject: injected
    }, WorkspaceOnlyPluginSettings));
    // 任务 D（修订版）：会话档位选择器放在 composer 的工具行里，
    // 与平台权限选择器同级（`conversation.input.permission` 紧挨着这个槽位之前渲染）。
    ctx.slots.inject("conversation.input.left", () => ctx.slots.register({
        name: "conversation.input.left",
        id: "workspace-only-scope",
        order: 10,
        locale: "settings.workspaceOnly",
        inject: (sessionId) => ({
            hooks: {workspaceOnly: controller.store},
            sessionId,
            load,
            setScope: (scope: string) => controller.setScope(sessionId as string, scope)
        })
    }, WorkspaceOnlyScopeSelect));
    // 会话页视图：当前工作区根目录的会话级白名单
    //（conversation.view 标签页，紧挨「对话 / 轨迹」）。
    ctx.slots.inject("conversation.view", () => ctx.slots.register({
        name: "conversation.view",
        id: "whitelist",
        order: 20,
        locale: "settings.workspaceOnly",
        label: () => t("view.whitelist"),
        inject: (sessionId) => ({
            hooks: {workspaceOnly: controller.store},
            sessionId,
            load,
            addEntry: (dir: string) => controller.allowAlways(dir, sessionId),
            removeEntry: (entry: unknown) => controller.removeAlways(entry)
        })
    }, WorkspaceOnlyWhitelistView));
    // 任务 B 的三键面板：在 composer 里落座一个 pending ask，
    // 与平台的权限升权接管完全同款。T21：影子黄点与卡片共用这一个
    // pending 域，precedence 按 `source` 动态给分——卡片 0、影子 -1（平台赢家
    // 规则 `precedence >= previous` 后到赢，卡片与官方审批卡永远压过影子，
    // 绝不遮蔽真实卡片）。曾为影子单独注册第二个域，与首版黄点全部失效
    // （卡片/徽章/黄点一齐消失）的时间点吻合，合并进单域后不再有该风险面。
    const registerPendingInteraction = ctx.uiSession.registerPendingInteraction((interaction) => interaction?.source === "workspace-only-notice" ? -1 : 0);
    // 任务 T12：按 requestId 记录在场的卡片。重复投递的 ask 负载绝不能
    // 二次落座——平台域对重复 key 会抛错，多余的席位卡片永远关不掉
    //（「卡片点了不关」的根因）。
    const seats = new Map<string, () => void>();
    // 任务 T13：提示面 store。`pendingStore` 镜像在场席位、供标题栏徽章使用。
    // 用对象包裹，让 `update` 的浅草稿 mutator 保持安全（裸数组状态会被展开
    // 成对象、丢掉 Array.prototype）。T19：toast 提示面已整体移除——它的文案
    // 会把主会话自己的 ask 误报成「子代理请求」，且卡片就在 composer 里；
    // 子代理 ask 改由父会话行的「待审批」黄点提示（下面的影子 pending 投影）。
    const pendingStore = createSnapshotStore<{entries: PendingAskView[]}>({entries: []});
    // T19：父会话行的「待审批」黄点。子代理的三键卡片在子代理自己的 composer
    // 里，父视图与会话行都看不见它。这个影子 pending 投影把平台的 warning
    // 状态点（行尾「待审批」标签）挂到父会话的会话行上。影子走卡片同一个
    // pending 域（precedence -1，见上），不设 `source: "workspace-only"`、
    // 也不是官方 PendingApproval 实例，composer 渲染链无人认领它，因此不会
    // 渲染出任何卡片。delegate 空转：影子不承载决策，插件卸载不影响 ask 裁决。
    const rowNotices = new Map<string, () => void>();
    const raiseRowNotice = (requestId: string, parentSessionId: string | null): void => {
        if (typeof parentSessionId !== "string" || parentSessionId === "") return;
        if (rowNotices.has(requestId)) return;
        let remove = (): void => {
        };
        try {
            remove = registerPendingInteraction({
                key: `workspace-only-notice:${requestId}`,
                kind: "approval",
                // 非 "workspace-only"：composer 链对它无人认领，只投影行状态。
                source: "workspace-only-notice",
                sessionId: parentSessionId,
                result: Promise.resolve("deny"),
                answerable: false,
                answer: () => Promise.resolve()
            }, async () => {
            });
        } catch {
            return;
        }
        rowNotices.set(requestId, remove);
    };
    const dropRowNotice = (requestId: string): void => {
        const remove = rowNotices.get(requestId);
        if (remove === void 0) return;
        rowNotices.delete(requestId);
        try {
            remove();
        } catch {
            // 平台已经撤过了。
        }
    };
    const raisePanel = (ask: AskWire | undefined): void => {
        if (ask === null || ask === void 0 || typeof ask.requestId !== "string") return;
        const requestId: string = ask.requestId;
        if (seats.has(requestId)) return;
        // 0.3.0-rc.1 的 `SessionPendingInteractionBase.sessionId` 是必需的
        // `SessionId`，而平台的 pending 投影按会话组织（`publishPendingInteractions`
        // 以 sessionId 为键）。没有会话标识的卡片永远渲染不出来——不落座，
        // 让 Host 的 presence 超时把这次 ask 交给回退链（通用问答 → 官方弹窗）。
        const sessionId = typeof ask.sessionId === "string" && ask.sessionId !== "" ? ask.sessionId : void 0;
        if (sessionId === void 0) return;
        // 形状对齐平台的 PendingApproval 契约：composer 的 pending-interaction
        // 投影是按 session 的，渲染按 `kind`/`key`/`sessionId`/`result` 匹配。
        // `kind: "approval"` 借用了侧边栏的可见 pending 白名单
        //（`visiblePendingKind` 只接受 approval/plan-review/question），
        // 所以 ask 待决期间会话行会亮起警告点。对官方面板是安全的：
        // composer 链的选举用 `instanceof PendingApproval`/`PendingQuestion`
        // 匹配它们，从不看 `kind`，所以这个借来的值不会把我们的卡片误交给
        // 官方组件（0.3.0-rc.1 复核：选举仍按 `instanceof`；若未来版本改按
        // `kind` 字符串选举就会冲突，必须回头复查）。`source` 是反向保护：
        // 我们的选择器绝不能认领官方的 PendingApproval，它的 `kind` 同样是
        // "approval"。
        const completion = Promise.withResolvers<unknown>();
        let settled = false;
        let remove = (): void => {
        };
        let selfDestruct: ReturnType<typeof setTimeout> | undefined;
        // 唯一的幂等撤座路径。点击结算和 Host 侧 dismiss 必须同步清掉
        // 提示 store——只靠 `completion.promise.then` 清理，就会在所有卡片
        // 都批完后留下过期的徽章条目（「徽章还显示 3」）。下面的 microtask
        // 只是双保险重跑一遍，并撤掉 composer 席位。
        const cleanup = (): void => {
            seats.delete(requestId);
            clearTimeout(selfDestruct);
            // T19：黄点的清理同样必须在结算同步路径做——只挂 `then` 会让
            // 全部审批后父会话行仍残留「待审批」。
            dropRowNotice(requestId);
            pendingStore.update((state) => {
                state.entries = state.entries.filter((entry) => entry.requestId !== requestId);
            });
        };
        const settle = (choice: string): Promise<unknown> => {
            if (settled) return Promise.resolve();
            settled = true;
            cleanup();
            completion.resolve(choice);
            return controller.call("decide", {requestId, choice}).catch((error: unknown) => {
                console.warn("[workspace-only] decide RPC failed:", error);
                throw error;
            });
        };
        // 任务 T12：不带裁决地撤座——Host 已经结掉这个 ask 了
        //（对话框超时、批量放行、或另一个客户端的点击），不欠 decide RPC，
        // 过期卡片必须撤掉。
        const dismiss = (): void => {
            if (settled) return;
            settled = true;
            cleanup();
            completion.resolve("deny");
        };
        const pending: PendingInteractionLike = {
            kind: "approval",
            source: "workspace-only",
            key: requestId,
            // 卡片的 presence 握手会把这个 id 报回 Host；没有它 announce()
            // 无法匹配这个 ask，Host 会退回到通用问答（双弹窗）。
            requestId,
            sessionId,
            toolName: String(ask.toolName ?? "tool"),
            reason: String(ask.reason ?? ""),
            dir: String(ask.dir ?? ""),
            // T29：倒计时初值透传给卡片（纯展示）；畸形值降级为不渲染倒计时。
            dialogTimeoutMs: typeof ask.dialogTimeoutMs === "number" && Number.isSafeInteger(ask.dialogTimeoutMs) && ask.dialogTimeoutMs >= 1
                ? ask.dialogTimeoutMs
                : void 0,
            result: completion.promise,
            get answerable() {
                return !settled;
            },
            answer: (choice: string) => settle(choice)
        };
        // 平台的 answerApproval 模式：registerPendingInteraction 返回席位的
        // remove()，结果结算后必须移除席位——否则即使做了裁决卡片也永远
        // 离不开 composer。cleanup() 是幂等的，所以这个 microtask 只是
        // 给「resolve 了 `completion` 却没 settle」的路径兜底（目前没有）。
        completion.promise.then(() => {
            cleanup();
            try {
                remove();
            } catch {
                // 框架已经撤过了。
            }
        });
        remove = registerPendingInteraction(pending, async () => {
            // 被撤下（面板被替换或销毁）：拒绝这个 ask。
            try {
                await settle("deny");
            } catch {
                // Host 侧超时反正也会结掉这个 ask。
            }
        });
        seats.set(requestId, dismiss);
        // 任务 T16：双保险自毁。Host 的 `askDone` 可能丢（通知丢失、重连
        // 竞态），过期卡片就会永远赖在 composer 里。Host 在自己的对话框
        // 超时时会结掉 ask，且拒绝永远 fail-closed，所以迟到的本地 dismiss
        // 不会改变裁决——它只是把卡片撤掉。从管理快照读取 Host 的截止时间。
        const deadline = controller.store.getSnapshot().dialogTimeoutMs;
        selfDestruct = setTimeout(() => {
            seats.get(requestId)?.();
        }, (Number.isSafeInteger(deadline) && deadline >= 1 ? deadline : 120_000) + SELF_DESTRUCT_GRACE_MS);
        // T13：为标题栏徽章镜像席位。上面的 `seats` 去重保证每个 requestId
        // 只出现一次。T19：toast 已移除；子代理 ask 在父会话行挂「待审批」
        // 黄点（影子 pending 投影）——主会话自己的 ask 不需要提示，卡片就在
        // composer 里，且平台的行黄点早已随卡片投影亮起。
        const notice: PendingAskView = {
            requestId,
            sessionId,
            parentSessionId: typeof ask.parentSessionId === "string" && ask.parentSessionId !== "" ? ask.parentSessionId : null,
            toolName: String(ask.toolName ?? "tool"),
            dir: String(ask.dir ?? "")
        };
        pendingStore.update((state) => {
            state.entries = [...state.entries, notice];
        });
        raiseRowNotice(requestId, notice.parentSessionId);
        // Presence：这个 handler 能跑起来本身就证明 Web 客户端在场。
        // 立刻 announce，而不是等 React 挂载卡片，这样 Host 的 presence
        // 窗口绝不会输给渲染周期；卡片自己的 announce 保留为幂等的第二次
        // 机会。任务 T16：Host 在不再认识这个 ask 时（已经结掉了）会答
        // `{ ok: false }`——迟到的卡片必须立刻撤掉，而不是等一个在席位
        // 出现之前就已广播的 `askDone`。
        controller.call("announce", {requestId}).then((result: unknown) => {
            if ((result as {ok?: unknown} | null)?.ok === false) dismiss();
        }, (error: unknown) => {
            console.warn("[workspace-only] announce RPC failed:", error);
        });
    };
    // 任务 T12：ask 在非本客户端点击的情况下结掉时（对话框超时、批量
    // 放行、另一个标签页的裁决），Host 会广播 `askDone`——撤掉卡片，
    // 别让过期席位赖在 composer 里。`seats` 存的是 dismiss 函数本体，
    // 直接调用它（曾经误写 `?.dismiss()`——TypeError 会把撤卡整个炸掉，
    // 黄点与卡片都残留）。
    const closePanel = (done: {readonly requestId?: unknown} | undefined): void => {
        if (done === null || done === void 0 || typeof done.requestId !== "string") return;
        seats.get(done.requestId)?.();
    };
    ctx.slots.inject("conversation.composer", () => ctx.slots.register({
        name: "conversation.composer",
        priority: 1,
        select: ({
                     sessionId,
                     pendingInteraction
                 }) => pendingInteraction?.source === "workspace-only" ? pendingInteraction : null,
        locale: "settings.workspaceOnly",
        inject: () => ({
            // Presence 握手：卡片实际挂载后 announce 一次自己，这样 Host
            // 绝不会干等一个从未渲染出来的面板。与 raisePanel 里的到达
            // announce 幂等。任务 T16：`{ ok: false }` 表示 Host 已经结掉
            // 这个 ask——撤掉迟到卡片，别让它永远占着席位。
            announce: (requestId: string) => {
                controller.call("announce", {requestId}).then((result: unknown) => {
                    if ((result as {ok?: unknown} | null)?.ok === false) seats.get(requestId)?.();
                }, (error: unknown) => {
                    console.warn("[workspace-only] announce RPC failed:", error);
                });
            }
        })
    }, WorkspaceOnlyAskCard));
    // T13：会话标题栏徽章。`conversation.session.header.actions` 是标题旁的
    // 动作列表槽位（官方 `AgentPresetLabel` order -10、`AgentTerminalOpener`
    // 默认 0 都在这里）。0.2.2-rc.3 起「N 个子智能体」下拉迁进会话面板
    //（`conversation.session.panel.section`），本徽章不再「紧跟子代理下拉」，
    // 但标题旁仍是「这个会话有子代理在等确认」的最佳落点，故保留 order 11。
    // 平台把打开的 Session 作为 `sessionId` 连同 `useSessions` hook 传下来。
    // 点击徽章用 `uiWorkspace.openSession` 打开第一个隐藏的 ask：跳子代理
    // 必须传 `SubagentAddress`——裸 SessionId 会被当普通会话打开、历史加载
    // 报 `subagent/not-found`。
    ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
        name: "conversation.session.header.actions",
        id: "workspace-only-pending",
        order: 11,
        locale: "settings.workspaceOnly",
        inject: (sessionId) => ({
            hooks: {pending: pendingStore},
            sessionId,
            openPending: (target: string | SubagentAddressLike) => {
                // 负载畸形时 fail-closed：不导航。
                if (typeof target === "string") {
                    if (target.length > 0) ctx.uiWorkspace.openSession(target);
                    return;
                }
                if (target === null || target === void 0 || typeof target.childSessionId !== "string") return;
                // 徽章从列表行的 `parentId` 拼出地址（mode 未知）；平台若知道
                // 精确的 SubagentAddress 就优先用它，避免猜测 mode。
                const exact = ctx.sessions?.subagentAddress?.(target.childSessionId);
                ctx.uiWorkspace.openSession(exact ?? target);
            }
        })
    }, WorkspaceOnlyPendingBadge));
    ctx.effect(() => {
        const refresh = (): void => {
            controller.load();
        };
        // 借用 `settings/document-updated`（转发白名单上的 emit 事件）当
        // host→client 的 ask 通道：平台契约里第二参是 `revision: number`
        //（`dsh-settings` 的类型声明），本插件用它携带 `{ask}`/`{askDone}`。
        // 转发层只做 lossless-JSON 断言、参数原样展开，所以运行时可通；
        // 0.3.0-rc.1 仍未校验该事件的载荷类型。`extra` 必须按 unknown 读、
        // 只在判形后使用——平台自己的 revision 数字也会走同一条监听器。
        const disposers = [ctx.remote.$on("settings/document-updated", (ns, extra) => {
            if (extra?.ask != null) {
                raisePanel(extra.ask);
                return;
            }
            if (extra?.askDone != null) {
                closePanel(extra.askDone);
                return;
            }
            // 档位/白名单的跨窗口同步：Host 在 `setScope`、`addAlways`/`removeAlways`
            // 落库后广播。档位先乐观落地（不等重拉，避免回显闪回），再后台重拉兜底；
            // 白名单只有重拉。
            if (extra?.scopeChanged != null) {
                const changed = extra.scopeChanged;
                if (typeof changed.rootId === "string" && typeof changed.scope === "string") {
                    controller.applyScope(changed.rootId, changed.scope);
                }
                void controller.refreshRemote();
                return;
            }
            if (extra?.listsChanged != null) {
                void controller.refreshRemote();
                return;
            }
            if (ns !== "workspace-only") return;
            refresh();
        })];
        return () => {
            controller.dispose();
            for (const dispose of disposers) dispose();
        };
    }, "workspace-only: settings invalidations");
}

export {apply, inject};
