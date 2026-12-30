import {useEffect, useState} from "react";
import type {ChangeEvent, JSX, KeyboardEvent} from "react";
import {Button, Input, Menu, Switch} from "@deepseek-ai/dsh-client-ui-primitives";
import type {MenuEntry} from "@deepseek-ai/dsh-client-ui-primitives";
import {globalEntries, SCOPE_OPTIONS} from "./shared.ts";
import type {TranslateFn} from "./shared.ts";
import type {SettingsState} from "./settings-store.ts";
import {parseCatalogGroups} from "./model-catalog.ts";
import type {CatalogGroupLike, CatalogModelLike} from "./model-catalog.ts";
import {WorkspaceOnlyDeletedGroups} from "./WorkspaceOnlyDeletedGroups.tsx";
import css from "./WorkspaceOnlySection.module.css";
import entryRowCss from "./entryRow.module.css";

export interface SectionProps {
    load: () => unknown;
    select: (enabled: boolean) => unknown;
    addGlobalAlways: (dir: string) => unknown;
    removeAlways: (entry: string) => unknown;
    addDeny: (entry: string) => unknown;
    removeDeny: (entry: string) => unknown;
    clearRecent: () => unknown;
    setScope: (sessionId: string, scope: string) => unknown;
    /** 任务 T39：学习层 Config 字段写回（LLM 整理开关/模型/推理等级）。 */
    setLearnConfig: (fields: Record<string, unknown>) => unknown;
    /** 任务 T39：重置学习数据。 */
    resetLearnData: () => unknown;
    /** 任务 T39：立即执行一轮 LLM 整理。 */
    runLlmTidy: () => Promise<unknown>;
    /** 任务 T45：删除一条 LLM 整理产出的组规则。 */
    removeLlmGroupRule: (id: string) => unknown;
    /** 任务 T57：恢复一条被删除的组规则（解除屏蔽并按当前真实样本重建）。 */
    restoreLlmGroupRule: (id: string) => Promise<{restored: boolean; rebuilt: boolean}>;
    /** 任务 T57：进入已删除组规则二级页面时刷新屏蔽列表。 */
    refreshGroupRuleTombstones: () => unknown;
    /** 任务 T39：模型目录（0.3.0-rc.1 走 `ctx.get("remote.models")`，旧宿主回落 session），供模型下拉。 */
    modelCatalog: () => Promise<unknown>;
    useWorkspaceOnly: (selector: (snapshot: SettingsState) => SettingsState) => SettingsState;
    t: TranslateFn;
}

/** 任务 T39：模型目录分组类型见 `./model-catalog.ts`（T39-fix 起解析也在那边，可单测）。 */

/**
 * T39-fix：官方 Menu 弹层形态的选择器（触发按钮 + `selection: "check"` 勾选 +
 * 分组标题 MenuLabel + 组间分隔线；视觉语言与官方模型选择器同基座 ui-primitives Menu）。
 */
function PickRow({value, options, disabled, onPick}: {
    value: string;
    options: ReadonlyArray<{id: string; label: string; group?: string | undefined}>;
    disabled: boolean;
    onPick: (id: string) => void;
}): JSX.Element {
    const [open, setOpen] = useState(false);
    const entries: MenuEntry[] = [];
    let lastGroup: string | undefined;
    for (const option of options) {
        if (option.group !== undefined && option.group !== lastGroup) {
            if (entries.length > 0) entries.push({type: "separator", id: `sep:${option.group}`});
            entries.push({type: "label", id: `group:${option.group}`, text: option.group});
            lastGroup = option.group;
        }
        entries.push({id: option.id, label: option.label});
    }
    const current = options.find((option) => option.id === value);
    return (
        <Menu
            open={open}
            portal
            anchor={(
                <button
                    type="button"
                    className={entryRowCss.mini}
                    disabled={disabled}
                    onClick={() => {
                        setOpen((prior) => !prior);
                    }}
                >
                    {current?.label ?? value} ▾
                </button>
            )}
            items={entries}
            selectedId={value}
            onSelect={(id) => {
                setOpen(false);
                onPick(id);
            }}
            onClose={() => {
                setOpen(false);
            }}
        />
    );
}

/**
 * 设置分区页（独立导航项，`settings.section`）：全局开关、全局总是
 * 允许白名单（会话级条目在会话页的白名单视图里）、deny 规则、最近
 * 询问（一键加白），以及当前以更宽档位运行的会话。
 */
export function WorkspaceOnlySection(
    {
        load,
        select,
        addGlobalAlways,
        removeAlways,
        addDeny,
        removeDeny,
        clearRecent,
        setScope,
        setLearnConfig,
        resetLearnData,
        runLlmTidy,
        removeLlmGroupRule,
        restoreLlmGroupRule,
        refreshGroupRuleTombstones,
        modelCatalog,
        useWorkspaceOnly,
        t
    }: SectionProps
): JSX.Element | null {
    const state = useWorkspaceOnly((snapshot) => snapshot);
    const [denyDraft, setDenyDraft] = useState("");
    const [allowDraft, setAllowDraft] = useState("");
    // 任务 T39：学习与自动整理面板的状态。
    const [confirmReset, setConfirmReset] = useState(false);
    const [tidyBusy, setTidyBusy] = useState(false);
    const [tidyInfo, setTidyInfo] = useState<string | null>(null);
    const [resetInfo, setResetInfo] = useState<string | null>(null);
    const [resetBusy, setResetBusy] = useState(false);
    const [catalog, setCatalog] = useState<unknown>(null);
    const [catalogFailed, setCatalogFailed] = useState(false);
    // 任务 T57：设置主页 / 已删除组规则二级页面之间的视图切换（不持久化、不改 URL）。
    const [view, setView] = useState<"main" | "deleted">("main");
    useEffect(() => {
        load();
    }, [load]);
    useEffect(() => {
        let alive = true;
        void (async () => {
            try {
                const raw = await modelCatalog();
                if (alive) setCatalog(raw);
            } catch {
                // 模型目录不可用：下拉只剩「跟随当前模型」，并给出提示（T39-fix）。
                if (alive) setCatalogFailed(true);
            }
        })();
        return () => {
            alive = false;
        };
    }, [modelCatalog]);
    /**
     * 改学习配置（T43）：同时清掉上一次整理的结果文案。旧文案是**上一次执行
     * 时**的快照，开关/模型一改就不再对应当前设置（用户曾看到「开关明明开着
     * 却显示 llmAssist off」），留着只会误导。
     */
    const changeLearnConfig = (fields: Record<string, unknown>): void => {
        setTidyInfo(null);
        void setLearnConfig(fields);
    };
    /** 把整理摘要翻成可读文案（宿主原始词不出现在界面上，T43）。 */
    const describeTidy = (raw: {status?: unknown; appliedCount?: unknown; detail?: unknown}): string => {
        const status = typeof raw.status === "string" ? raw.status : "";
        const detail = typeof raw.detail === "string" ? raw.detail : "";
        if (status === "skipped") return t("learn.tidySkipped");
        if (status === "failed") {
            if (detail === "no model") return t("learn.tidyNoModel");
            const cause = detail === "" ? t("error.remote") : detail;
            return t("learn.tidyFailed", {detail: cause});
        }
        const count = typeof raw.appliedCount === "number" ? raw.appliedCount : 0;
        if (detail === "no samples" || count === 0) return t("learn.tidyNoSamples");
        return t("learn.tidyOk", {count});
    };
    const tidyNow = async (): Promise<void> => {
        setTidyBusy(true);
        setTidyInfo(t("learn.tidyRunning"));
        try {
            const raw = await runLlmTidy() as {status?: unknown; appliedCount?: unknown; detail?: unknown} | null | undefined;
            if (raw == null || typeof raw !== "object") {
                // 任务 T42：RPC 本身没返回对象（通道/服务异常）。此前这里报成
                // "管理通道不可用"，把「整理失败」误指成「通道断了」——分开叙述。
                setTidyInfo(t("learn.tidyFailed", {detail: t("error.remote")}));
            } else {
                setTidyInfo(describeTidy(raw));
            }
        } finally {
            setTidyBusy(false);
        }
    };
    /**
     * 重置学习数据（T43）：等宿主回话再叙述结果——此前按钮点完毫无反馈，
     * 「重置学习数据」是否生效无从判断。
     */
    const resetNow = async (): Promise<void> => {
        setConfirmReset(false);
        setResetBusy(true);
        setResetInfo(null);
        try {
            const raw = await resetLearnData() as {reset?: unknown} | null | undefined;
            setResetInfo(raw != null && typeof raw === "object" && raw.reset === true ? t("learn.resetOk") : t("learn.resetFailed"));
        } finally {
            setResetBusy(false);
        }
    };
    if (state.status === "unavailable") return null;
    if (view === "deleted") {
        return (
            <WorkspaceOnlyDeletedGroups
                tombstones={state.llmGroupRuleTombstones ?? []}
                t={t}
                loadTombstones={refreshGroupRuleTombstones}
                restoreLlmGroupRule={restoreLlmGroupRule}
                onBack={() => {
                    setView("main");
                }}
            />
        );
    }
    const busy = state.status === "loading" || state.status === "saving";
    const enabled = state.enabled === true;
    const description = state.error ?? t("description");
    const always = state.always ?? [];
    const globals = globalEntries(always);
    const builtin = Array.isArray(state.builtinAlways) ? state.builtinAlways : [];
    const deny = state.deny ?? [];
    const recent = state.recent ?? [];
    const sessions = state.sessions ?? [];
    // 档位作用域是血缘根：主代理与它全部子代理同值，所以这里按 rootId 去重，
    // 一个血缘只列一行；取消也写回该血缘的根 id（写入本来就落在根上）。
    // 旧快照没有 rootId 的条目按自身 id 参与去重（向后兼容）。
    const widenedRoots: Array<{id: string; label: string; scope: string}> = (() => {
        const seen = new Set<string>();
        const rows: Array<{id: string; label: string; scope: string}> = [];
        for (const session of sessions) {
            if (session.scope === "workspace") continue;
            const key = typeof session.rootId === "string" && session.rootId !== "" ? session.rootId : session.id;
            if (seen.has(key)) continue;
            seen.add(key);
            const rootRow = sessions.find((entry) => entry.id === key) ?? session;
            rows.push({
                id: key,
                label: (rootRow.cwd || "").trim() !== "" ? String(rootRow.cwd) : key,
                scope: session.scope
            });
        }
        return rows;
    })();
    const scopeLabel = (scope: string): string => {
        const option = SCOPE_OPTIONS.find((item) => item.id === scope);
        return option === void 0 ? String(scope) : t(option.labelKey);
    };
    // 任务 T39：学习层配置的展示值（旧宿主缺字段时取默认）。
    const learn = state.learnConfig ?? {autoApproveFromHistory: true, llmAssist: true, llmModel: "auto", llmReasoningEffort: "default", llmSecondOpinion: false};
    // 任务 T45：LLM 整理产出的组规则（旧宿主无该端点 → 空数组，区块照常显示"暂无"）。
    const groupRules = state.llmGroupRules ?? [];
    // 任务 T57：已删除组规则的入口计数（旧宿主无该端点 → 0）。
    const tombstoneCount = (state.llmGroupRuleTombstones ?? []).length;
    const catalogGroups = parseCatalogGroups(catalog);
    const selectedModel = ((): CatalogModelLike | undefined => {
        if (learn.llmModel === "auto") return void 0;
        const splitAt = learn.llmModel.lastIndexOf("::");
        if (splitAt <= 0) return void 0;
        const groupId = learn.llmModel.slice(0, splitAt);
        const modelId = learn.llmModel.slice(splitAt + 2);
        return catalogGroups.find((group) => group.id === groupId)?.models.find((model) => model.id === modelId);
    })();
    const efforts = selectedModel?.efforts ?? [];
    // T39-fix：Menu 弹层的选项表（`group` 首现时由 PickRow 插分组标题）。
    const modelOptions: ReadonlyArray<{id: string; label: string; group?: string | undefined}> = [
        {id: "auto", label: t("pluginModel.modelAuto")},
        ...catalogGroups.flatMap((group) => group.models.map((model) => ({
            id: `${group.id}::${model.id}`, label: model.name, group: group.name
        })))
    ];
    const effortOptions: ReadonlyArray<{id: string; label: string; group?: string | undefined}> = [
        {id: "default", label: t("pluginModel.effortDefault")},
        ...efforts.map((effort) => ({id: effort.id, label: effort.name}))
    ];
    return (
        <div className={css.page}>
            <div className={css.pageHead}>
                <div className={css.pageTitle}>{t("title")}</div>
                <Switch
                    checked={enabled}
                    label={t("title")}
                    title={busy ? t("loading") : undefined}
                    disabled={busy || !state.writable}
                    onChange={(next) => {
                        select(next);
                    }}
                />
            </div>
            <div className={css.desc} role={state.error === null ? void 0 : "alert"}>{description}</div>
            <div className={css.panel}>
                <div className={entryRowCss.list}>
                    <div className={css.title}>{t("always.builtinTitle")}</div>
                    {builtin.map((entry) => (
                        <div className={entryRowCss.item} key={`builtin:${entry}`}>
                            <span className={entryRowCss.path} title={entry}>{entry}</span>
                        </div>
                    ))}
                    <div className={css.desc}>{t("always.builtinHint")}</div>
                </div>
                <div className={entryRowCss.list}>
                    <div className={css.title}>{t("always.title")}</div>
                    {globals.length === 0 ? (
                        <div className={entryRowCss.item}>{t("always.empty")}</div>
                    ) : globals.map((entry) => (
                        <div className={entryRowCss.item} key={entry}>
                            <span className={entryRowCss.path} title={entry}>{entry}</span>
                            <button
                                type="button"
                                className={entryRowCss.mini}
                                disabled={busy}
                                onClick={() => {
                                    removeAlways(entry);
                                }}
                            >
                                {t("always.remove")}
                            </button>
                        </div>
                    ))}
                    <div className={entryRowCss.fieldRow}>
                        <Input
                            className={entryRowCss.grow}
                            value={allowDraft}
                            placeholder={t("always.placeholder")}
                            disabled={busy}
                            onChange={(event: ChangeEvent<HTMLInputElement>) => {
                                setAllowDraft(event.target.value);
                            }}
                            onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                                if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
                                const entry = allowDraft.trim();
                                if (entry !== "") {
                                    addGlobalAlways(entry);
                                    setAllowDraft("");
                                }
                            }}
                        />
                        <Button
                            variant="outline"
                            size="sm"
                            disabled={busy || allowDraft.trim() === ""}
                            onClick={() => {
                                const entry = allowDraft.trim();
                                if (entry !== "") {
                                    addGlobalAlways(entry);
                                    setAllowDraft("");
                                }
                            }}
                        >
                            {t("always.add")}
                        </Button>
                    </div>
                </div>
                <div className={entryRowCss.list}>
                    <div className={css.title}>{t("deny.title")}</div>
                    {deny.length === 0 ? (
                        <div className={entryRowCss.item}>{t("deny.empty")}</div>
                    ) : deny.map((entry) => (
                        <div className={entryRowCss.item} key={entry}>
                            <span className={entryRowCss.path} title={entry}>{entry}</span>
                            <button
                                type="button"
                                className={entryRowCss.mini}
                                disabled={busy}
                                onClick={() => {
                                    removeDeny(entry);
                                }}
                            >
                                {t("deny.remove")}
                            </button>
                        </div>
                    ))}
                    <div className={entryRowCss.fieldRow}>
                        <Input
                            className={entryRowCss.grow}
                            value={denyDraft}
                            placeholder={t("deny.placeholder")}
                            disabled={busy}
                            onChange={(event: ChangeEvent<HTMLInputElement>) => {
                                setDenyDraft(event.target.value);
                            }}
                            onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                                if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
                                const entry = denyDraft.trim();
                                if (entry !== "") {
                                    addDeny(entry);
                                    setDenyDraft("");
                                }
                            }}
                        />
                        <Button
                            variant="outline"
                            size="sm"
                            disabled={busy || denyDraft.trim() === ""}
                            onClick={() => {
                                const entry = denyDraft.trim();
                                if (entry !== "") {
                                    addDeny(entry);
                                    setDenyDraft("");
                                }
                            }}
                        >
                            {t("deny.add")}
                        </Button>
                    </div>
                </div>
                {recent.length === 0 ? null : (
                    <div className={entryRowCss.list}>
                        <div className={css.title}>
                            {t("recent.title")}{" "}
                            <button
                                type="button"
                                className={entryRowCss.mini}
                                onClick={() => {
                                    clearRecent();
                                }}
                            >
                                {t("recent.clear")}
                            </button>
                        </div>
                        {recent.slice(0, 20).map((entry) => (
                            <div className={entryRowCss.item} key={`${entry.dir}|${entry.at}`}>
                                <span className={entryRowCss.path} title={entry.dir}>{entry.dir}</span>
                                <button
                                    type="button"
                                    className={entryRowCss.mini}
                                    disabled={busy}
                                    onClick={() => {
                                        addGlobalAlways(entry.dir);
                                    }}
                                >
                                    {t("always.addGlobal")}
                                </button>
                            </div>
                        ))}
                    </div>
                )}
                {widenedRoots.length === 0 ? null : (
                    <div className={entryRowCss.list}>
                        <div className={css.title}>{t("session.title")}</div>
                        {widenedRoots.map((entry) => (
                            <div className={entryRowCss.item} key={entry.id}>
                                <span className={entryRowCss.path} title={entry.id}>{entry.label}</span>
                                <span className={css.badge}>{scopeLabel(entry.scope)}</span>
                                <button
                                    type="button"
                                    className={entryRowCss.mini}
                                    disabled={busy}
                                    onClick={() => {
                                        setScope(entry.id, "workspace");
                                    }}
                                >
                                    {t("session.cancel")}
                                </button>
                            </div>
                        ))}
                    </div>
                )}
            </div>
            {/* T49：插件级通用模型 —— 独立区块。插件内所有需要大模型的功能
                （学习数据整理 + 超时后的二次复核）都读这一份配置；字段名仍是
                `llmModel`/`llmReasoningEffort`，因此已选模型不会因这次搬迁丢失。 */}
            <div className={css.panel}>
                <div className={css.title}>{t("pluginModel.title")}</div>
                <div className={entryRowCss.list}>
                    <div className={css.desc}>{t("pluginModel.desc")}</div>
                    {catalogFailed ? <div className={css.learnError}>{t("learn.catalogError")}</div> : null}
                    <div className={entryRowCss.item}>
                        <span className={entryRowCss.path}>{t("pluginModel.model")}</span>
                        <PickRow
                            value={learn.llmModel}
                            options={modelOptions}
                            disabled={busy || !state.writable}
                            onPick={(id) => {
                                changeLearnConfig({llmModel: id, llmReasoningEffort: "default"});
                            }}
                        />
                    </div>
                    {efforts.length === 0 ? (
                        <div className={entryRowCss.item}>
                            <span className={entryRowCss.path}>{t("pluginModel.effort")}</span>
                            <span>{t("pluginModel.effortDefault")}</span>
                        </div>
                    ) : (
                        <div className={entryRowCss.item}>
                            <span className={entryRowCss.path}>{t("pluginModel.effort")}</span>
                            <PickRow
                                value={learn.llmReasoningEffort === "default" || efforts.some((effort) => effort.id === learn.llmReasoningEffort) ? learn.llmReasoningEffort : "default"}
                                options={effortOptions}
                                disabled={busy || !state.writable}
                                onPick={(id) => {
                                    changeLearnConfig({llmReasoningEffort: id});
                                }}
                            />
                        </div>
                    )}
                </div>
            </div>
            <div className={css.panel}>
                <div className={css.title}>{t("learn.title")}</div>
                {/* T39-fix：写回失败/目录失败的错误不再无声（此前只进顶部描述区，易被当"无反应"）。 */}
                {state.error != null && state.error !== "" ? <div className={css.learnError}>{state.error}</div> : null}
                {catalogFailed ? <div className={css.learnError}>{t("learn.catalogError")}</div> : null}
                <div className={entryRowCss.list}>
                    <div className={css.desc}>{t("learn.desc")}</div>
                    {/* T49：模型已搬到上方独立区块，这里只留一行指引，避免读者以为配置没了。 */}
                    <div className={css.desc}>{t("learn.machineHint")}</div>
                    <div className={entryRowCss.item}>
                        <span className={entryRowCss.path}>{t("learn.autoApprove")}</span>
                        <Switch
                            checked={learn.autoApproveFromHistory}
                            label={t("learn.autoApprove")}
                            disabled={busy || !state.writable}
                            onChange={(next) => {
                                setLearnConfig({autoApproveFromHistory: next});
                            }}
                        />
                    </div>
                    <div className={css.desc}>{t("learn.autoApproveDesc")}</div>
                    <div className={entryRowCss.item}>
                        <span className={entryRowCss.path}>{t("learn.secondOpinion")}</span>
                        <Switch
                            checked={learn.llmSecondOpinion}
                            label={t("learn.secondOpinion")}
                            disabled={busy || !state.writable}
                            onChange={(next) => {
                                changeLearnConfig({llmSecondOpinion: next});
                            }}
                        />
                    </div>
                    <div className={css.desc}>{t("learn.secondOpinionDesc")}</div>
                    <div className={entryRowCss.item}>
                        <span className={entryRowCss.path}>{t("learn.assist")}</span>
                        <Switch
                            checked={learn.llmAssist}
                            label={t("learn.assist")}
                            disabled={busy || !state.writable}
                            onChange={(next) => {
                                changeLearnConfig({llmAssist: next});
                            }}
                        />
                    </div>
                    <div className={entryRowCss.item}>
                        <span className={entryRowCss.path}>{tidyInfo === null ? "" : tidyInfo}</span>
                        <button
                            type="button"
                            className={entryRowCss.mini}
                            disabled={busy || tidyBusy}
                            onClick={() => {
                                void tidyNow();
                            }}
                        >
                            {tidyBusy ? t("learn.tidyRunning") : t("learn.tidy")}
                        </button>
                    </div>
                    <div className={entryRowCss.item}>
                        <span className={entryRowCss.path}>{confirmReset ? t("learn.resetConfirm") : (resetInfo ?? "")}</span>
                        <button
                            type="button"
                            className={entryRowCss.mini}
                            disabled={busy || resetBusy}
                            onClick={() => {
                                if (!confirmReset) {
                                    setConfirmReset(true);
                                    return;
                                }
                                void resetNow();
                            }}
                        >
                            {t("learn.reset")}
                        </button>
                    </div>
                    <div className={entryRowCss.list}>
                        <div className={entryRowCss.item}>
                            <div className={css.title}>{t("learn.groups")}</div>
                            <span className={entryRowCss.grow} />
                            <button
                                type="button"
                                className={entryRowCss.mini}
                                onClick={() => {
                                    setView("deleted");
                                }}
                            >
                                {t("learn.deletedEntry", {count: tombstoneCount})}
                            </button>
                        </div>
                        <div className={css.desc}>{t("learn.groupsDesc")}</div>
                        {groupRules.length === 0 ? (
                            <div className={entryRowCss.item}>{t("learn.groupsEmpty")}</div>
                        ) : groupRules.map((rule) => (
                            <div className={entryRowCss.item} key={rule.id}>
                                <span className={entryRowCss.path} title={`${rule.tool} | ${rule.command} | ${rule.dir}`}>
                                    {`${rule.tool} | ${rule.command === "" ? "*" : rule.command} | ${rule.dir === "" ? "*" : rule.dir}`}
                                </span>
                                <span className={css.badge}>
                                    {t("learn.groupSummary", {sample: rule.sampleCount, allow: rule.allowCount, deny: rule.denyCount})}
                                </span>
                                <button
                                    type="button"
                                    className={entryRowCss.mini}
                                    disabled={busy}
                                    onClick={() => {
                                        removeLlmGroupRule(rule.id);
                                    }}
                                >
                                    {t("learn.groupRemove")}
                                </button>
                            </div>
                        ))}
                    </div>
                    <div className={css.desc}>{t("learn.privacy")}</div>
                </div>
            </div>
        </div>
    );
}
