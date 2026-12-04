import {useEffect, useState} from "react";
import type {JSX} from "react";
import {IconChevronDownOutlineRegular, Menu} from "@deepseek-ai/dsh-client-ui-primitives";
import {SCOPE_OPTIONS, scopeGlyph} from "./shared.ts";
import type {TranslateFn} from "./shared.ts";
import type {SettingsState} from "./settings-store.ts";
import css from "./WorkspaceOnlyScopeSelect.module.css";

export interface ScopeSelectProps {
    useWorkspaceOnly: (selector: (snapshot: SettingsState) => SettingsState) => SettingsState;
    sessionId: string | undefined;
    setScope: (scope: string) => void;
    load: () => unknown;
    t: TranslateFn;
}

/**
 * 会话档位选择器，位于 composer 工具行、紧挨平台权限选择器——
 * 与 @deepseek-ai/dsh-client-ui-permission-presets 的 PermissionSelect
 * 同款触发器 + Menu 界面。设置单个会话的门禁档位：
 * 仅工作区内 / 工作区外只读 / 完全放开。全局开关关闭或未打开会话时隐藏。
 */
export function WorkspaceOnlyScopeSelect({useWorkspaceOnly, sessionId, setScope, load, t}: ScopeSelectProps): JSX.Element | null {
    const state = useWorkspaceOnly((snapshot) => snapshot);
    const [open, setOpen] = useState(false);
    useEffect(() => {
        load();
    }, [load]);
    // 档位的作用域是血缘根（Host 侧 `session-state.ts` 的 `scopeKeyOf`）：主代理
    // 与它所有子代理同值。先按会话 id 找条目；子代理尚未进管理快照时按 rootId
    // 反查（同血缘的任一条目即当前值），最后才退回最严档——不能因为快照没就位
    // 就把已放宽的会话显示成「仅工作区内」。
    const session = (state.sessions ?? []).find((entry) => entry.id === sessionId)
        ?? (state.sessions ?? []).find((entry) => typeof entry.rootId === "string" && entry.rootId === sessionId);
    const scope = session?.scope ?? "workspace";
    // 全局开关关闭或未打开会话时隐藏：没有门禁，会话档位无事可做。
    if (state.status === "unavailable" || state.enabled !== true || sessionId === void 0) return null;
    const current = SCOPE_OPTIONS.find((option) => option.id === scope) ?? SCOPE_OPTIONS[0];
    const busy = state.status === "loading" || state.status === "saving";
    return (
        <Menu
            open={open}
            onClose={() => {
                setOpen(false);
            }}
            items={SCOPE_OPTIONS.map((option) => ({
                id: option.id,
                label: t(option.labelKey),
                icon: scopeGlyph(option.id)
            }))}
            selectedId={current.id}
            onSelect={(id) => {
                setOpen(false);
                if (id === scope) return;
                setScope(id);
            }}
            side="top"
            portal
            anchor={
                <button
                    type="button"
                    className={css.scope}
                    aria-haspopup="menu"
                    aria-expanded={open}
                    title={t("scope.tooltip")}
                    disabled={busy}
                    onClick={() => {
                        setOpen((value) => !value);
                    }}
                >
                    <span className={css.scopeIcon} aria-hidden>{scopeGlyph(current.id)}</span>
                    <span className={css.scopeLabel}>{t(current.labelKey)}</span>
                    <span className={css.scopeChevron} data-open={String(open)} aria-hidden>
                        <IconChevronDownOutlineRegular/>
                    </span>
                </button>
            }
        />
    );
}
