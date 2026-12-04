import {useEffect, useState} from "react";
import type {ChangeEvent, JSX, KeyboardEvent} from "react";
import {Button, Input} from "@deepseek-ai/dsh-client-ui-primitives";
import {scopedEntries} from "./shared.ts";
import type {SessionAlwaysEntry, TranslateFn} from "./shared.ts";
import type {SettingsState} from "./settings-store.ts";
import css from "./WorkspaceOnlyWhitelistView.module.css";
import entryRowCss from "./entryRow.module.css";

export interface WhitelistViewProps {
    useWorkspaceOnly: (selector: (snapshot: SettingsState) => SettingsState) => SettingsState;
    sessionId: string | undefined;
    addEntry: (dir: string) => unknown;
    removeEntry: (entry: SessionAlwaysEntry) => unknown;
    load: () => unknown;
    t: TranslateFn;
}

/**
 * 会话页视图（conversation.view 标签页「白名单目录」）：本会话工作区
 * 根目录的会话级白名单条目——即询问卡片「总是允许该目录」写入的内容。
 * 全局条目在 设置 → Workspace Only 中管理。
 */
export function WorkspaceOnlyWhitelistView({useWorkspaceOnly, sessionId, addEntry, removeEntry, load, t}: WhitelistViewProps): JSX.Element {
    const state = useWorkspaceOnly((snapshot) => snapshot);
    const [draft, setDraft] = useState("");
    useEffect(() => {
        load();
    }, [load]);
    const busy = state.status === "loading" || state.status === "saving";
    // 会话级条目按血缘根（主会话 id）过滤：子代理会话的视图与它的主会话
    // 共享同一批条目，不同主会话互相隔离（T20）。rootId/root 取自管理快照
    //（sessions[]），每次 store 发布都重新读取，首份快照到位后列表就保持正确。
    // 子代理尚未进快照时按 rootId 反查同血缘的条目，**不退回到自身 id**——
    // 那会显示一个空列表、并让写入落到只有它自己看得到的目录上。
    const sessions = state.sessions ?? [];
    const own = sessions.find((entry) => entry.id === sessionId);
    const lineage = own ?? sessions.find((entry) => typeof entry.rootId === "string" && entry.rootId === sessionId);
    const rootId = lineage?.rootId ?? sessionId;
    const rootRow = sessions.find((entry) => entry.id === rootId) ?? lineage;
    const root = rootRow?.cwd ?? "";
    const entries = scopedEntries(state.always ?? [], rootId);
    return (
        <div className={css.view}>
            <div className={css.viewTitle}>{t("panel.title")}</div>
            <div
                className={css.viewDesc}>{typeof root === "string" && root !== "" ? t("panel.desc", {root}) : t("panel.descNoRoot")}</div>
            {state.error === null ? null : (
                // 失败的添加/移除过去在这里静默死掉（「添加按钮没反应」）；
                // 现在把 remote 错误显示出来。
                <div className={css.viewDesc} role="alert">{state.error}</div>
            )}
            <div className={entryRowCss.fieldRow}>
                <Input
                    className={entryRowCss.grow}
                    value={draft}
                    placeholder={t("panel.placeholder")}
                    disabled={busy}
                    onChange={(event: ChangeEvent<HTMLInputElement>) => {
                        setDraft(event.target.value);
                    }}
                    onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                        if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
                        const entry = draft.trim();
                        if (entry !== "") {
                            addEntry(entry);
                            setDraft("");
                        }
                    }}
                />
                <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || draft.trim() === ""}
                    onClick={() => {
                        const entry = draft.trim();
                        if (entry !== "") {
                            addEntry(entry);
                            setDraft("");
                        }
                    }}
                >
                    {t("panel.add")}
                </Button>
            </div>
            {entries.length === 0 ? (
                <div className={css.viewEmpty}>{t("panel.empty")}</div>
            ) : (
                <div className={entryRowCss.list}>
                    {entries.map((entry) => (
                        <div className={entryRowCss.item} key={`${entry.session}|${entry.dir}`}>
                            <span className={entryRowCss.path} title={entry.dir}>{entry.dir}</span>
                            <button
                                type="button"
                                className={entryRowCss.mini}
                                disabled={busy}
                                onClick={() => {
                                    removeEntry(entry);
                                }}
                            >
                                {t("panel.remove")}
                            </button>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
