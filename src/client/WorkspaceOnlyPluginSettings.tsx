/**
 * 插件详情页「设置」槽位的入口（T56）。
 *
 * `plugins.bundle.settings` 的 owner props 会带 `subject`；这里先按 bundle
 * 归属过滤，再把其余 props（同一 `injected` 工厂提供的 hooks / 操作 / 文案）
 * 原样交给现有设置页组件。不复制表单、状态或请求逻辑。
 */
import type {JSX} from "react";
import {WorkspaceOnlySection} from "./WorkspaceOnlySection.tsx";
import type {SectionProps} from "./WorkspaceOnlySection.tsx";
import {isOwnPluginBundleSubject} from "./plugin-settings.ts";

/** `plugins.bundle.settings` 的 owner props + 现有设置页的注入面。 */
export interface WorkspaceOnlyPluginSettingsProps extends SectionProps {
    /** 宿主传入的详情页 subject；只用于筛选，不传给设置页组件。 */
    readonly subject?: unknown;
}

/**
 * 只在 Workspace Only 的 bundle 详情页渲染设置页；其他 bundle / row / item
 * 页面返回 null（槽位对所有 bundle 统一渲染，必须自行过滤）。
 */
export function WorkspaceOnlyPluginSettings({subject, ...section}: WorkspaceOnlyPluginSettingsProps): JSX.Element | null {
    if (!isOwnPluginBundleSubject(subject)) return null;
    return <WorkspaceOnlySection {...section} />;
}
