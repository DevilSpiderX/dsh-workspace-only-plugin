/**
 * 任务 T57：用户主动删除的 LLM 组规则（持久屏蔽列表）二级页面。
 *
 * 设置主页只在「整理产物」里留一个入口；进入后由本组件整页接管，顶部
 * 返回按钮回到设置主页。它不是弹窗/抽屉，也不注册新的设置导航项——
 * 独立设置分区与插件详情页 Settings tab 两个入口共用同一套视图。
 */
import {useEffect, useState} from "react";
import type {JSX} from "react";
import type {LlmGroupRuleTombstoneView} from "./settings-store.ts";
import type {TranslateFn} from "./shared.ts";
import css from "./WorkspaceOnlySection.module.css";
import entryRowCss from "./entryRow.module.css";

export interface DeletedGroupsProps {
    readonly tombstones: readonly LlmGroupRuleTombstoneView[];
    readonly t: TranslateFn;
    /** 进入页面时刷新一次屏蔽列表（另一个窗口可能刚删除/恢复过）。 */
    readonly loadTombstones: () => unknown;
    /** 解除单条屏蔽；宿主会按当前真实 K1 样本立即重建组规则。 */
    readonly restoreLlmGroupRule: (id: string) => Promise<{restored: boolean; rebuilt: boolean}>;
    readonly onBack: () => void;
}

export function WorkspaceOnlyDeletedGroups(
    {tombstones, t, loadTombstones, restoreLlmGroupRule, onBack}: DeletedGroupsProps
): JSX.Element {
    const [restoringId, setRestoringId] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [noticeError, setNoticeError] = useState(false);
    // 只在挂载时执行：每次进入二级页都会重新挂载，因此每次进入都会刷新。
    useEffect(() => {
        void loadTombstones();
    }, []);
    const restore = async (id: string): Promise<void> => {
        if (restoringId !== null) return;
        setRestoringId(id);
        setNotice(null);
        try {
            const result = await restoreLlmGroupRule(id);
            if (!result.restored) {
                setNoticeError(true);
                setNotice(t("learn.groupRestoreFailed"));
                return;
            }
            setNoticeError(false);
            setNotice(result.rebuilt ? t("learn.groupRestored") : t("learn.groupRestoredNoSamples"));
        } finally {
            setRestoringId(null);
        }
    };
    return (
        <div className={css.page}>
            <div className={css.pageHead}>
                <div className={css.pageTitle}>{t("learn.deletedTitle")}</div>
                <button
                    type="button"
                    className={entryRowCss.mini}
                    onClick={() => {
                        onBack();
                    }}
                >
                    {t("learn.deletedBack")}
                </button>
            </div>
            <div className={css.desc}>{t("learn.deletedDesc")}</div>
            <div className={css.panel}>
                <div className={entryRowCss.list}>
                    {notice === null ? null : (
                        <div className={noticeError ? css.learnError : css.desc} role={noticeError ? "alert" : "status"}>
                            {notice}
                        </div>
                    )}
                    {tombstones.length === 0 ? (
                        <div className={entryRowCss.item}>{t("learn.deletedEmpty")}</div>
                    ) : tombstones.map((rule) => (
                        <div className={entryRowCss.item} key={rule.id}>
                            <span className={entryRowCss.path} title={`${rule.tool} | ${rule.command} | ${rule.dir}`}>
                                {`${rule.tool} | ${rule.command === "" ? "*" : rule.command} | ${rule.dir === "" ? "*" : rule.dir}`}
                            </span>
                            <span className={css.badge}>
                                {t("learn.groupDeletedAt", {at: new Date(rule.deletedAt).toLocaleString()})}
                            </span>
                            <button
                                type="button"
                                className={entryRowCss.mini}
                                disabled={restoringId !== null}
                                onClick={() => {
                                    void restore(rule.id);
                                }}
                            >
                                {restoringId === rule.id ? t("learn.groupRestoring") : t("learn.groupRestore")}
                            </button>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}
