/**
 * 插件详情页「设置」槽位（T56）的 bundle 归属判定。
 *
 * DSH 0.4.0-rc.2 的 `plugins.bundle.settings` 是一个对所有 bundle 详情页
 * 统一渲染的 list 槽位，owner props 带 `subject: PluginsSubject`；它不会
 * 按注册者自动筛选。只有 `subject.kind === "bundle"` 且 `subject.pkg.name`
 * 等于本插件包名时才显示我们的设置页，其他插件页必须返回 null。
 *
 * 纯函数、无 React / 平台类型依赖，可被 `node --test` 与 verify 脚本直测。
 */

/** 本插件在宿主插件列表中的 npm 包名。 */
export const WORKSPACE_ONLY_PACKAGE = "dsh-workspace-only-plugin";

/**
 * `plugins.bundle.settings` 的 owner props 是否指向本插件的 bundle 详情页。
 *
 * 只做保守判定：任何畸形、缺字段或非 bundle 的 subject 都返回 false，
 * 这样设置页绝不会被误渲染到其他插件的页面。
 */
export function isOwnPluginBundleSubject(subject: unknown): boolean {
    if (subject === null || typeof subject !== "object") return false;
    const candidate = subject as {kind?: unknown; pkg?: unknown};
    if (candidate.kind !== "bundle") return false;
    if (candidate.pkg === null || typeof candidate.pkg !== "object") return false;
    return (candidate.pkg as {name?: unknown}).name === WORKSPACE_ONLY_PACKAGE;
}
