/**
 * 插件详情页「设置」槽位契约验证（T56，dsh 0.4.0-rc.2）。
 *
 * 直测 `src/client/plugin-settings.ts` 的 bundle 归属 predicate，并用源码看守
 * 钉住 `src/client/index.tsx` 同时保留 `settings.section`、新增
 * `plugins.bundle.settings` 注册且复用同一 `injected`。需先 `pnpm build`：
 * 最后核对压缩产物 `lib/client.js` 里两个槽位名都在（字符串不参与 mangle）。
 *
 *   node scripts/verify-plugin-settings-slot.ts
 */
import {readFileSync} from "node:fs";
import {isOwnPluginBundleSubject, WORKSPACE_ONLY_PACKAGE} from "../src/client/plugin-settings.ts";

let total = 0;
let pass = 0;
function check(name: string, ok: boolean, detail?: string): void {
    total += 1;
    if (ok) {
        pass += 1;
        console.log(`PASS  ${name}`);
    } else {
        console.log(`FAIL  ${name}${detail === undefined ? "" : ` — ${detail}`}`);
    }
}

check("本插件 bundle subject 命中", isOwnPluginBundleSubject({kind: "bundle", pkg: {name: WORKSPACE_ONLY_PACKAGE}}));
check("其他 bundle subject 不命中", !isOwnPluginBundleSubject({kind: "bundle", pkg: {name: "other-plugin"}}));
check("row subject 不命中", !isOwnPluginBundleSubject({kind: "row", pkg: {name: WORKSPACE_ONLY_PACKAGE}, row: {rowId: "workspace-only"}}));
check("item subject 不命中", !isOwnPluginBundleSubject({kind: "item", id: WORKSPACE_ONLY_PACKAGE}));
check("null subject 安全不命中", !isOwnPluginBundleSubject(null));
check("缺 pkg 的畸形 subject 不命中", !isOwnPluginBundleSubject({kind: "bundle"}));

const indexSource = readFileSync(new URL("../src/client/index.tsx", import.meta.url), "utf8");
const wrapperSource = readFileSync(new URL("../src/client/WorkspaceOnlyPluginSettings.tsx", import.meta.url), "utf8");
const sectionSource = readFileSync(new URL("../src/client/WorkspaceOnlySection.tsx", import.meta.url), "utf8");
const deletedSource = readFileSync(new URL("../src/client/WorkspaceOnlyDeletedGroups.tsx", import.meta.url), "utf8");
const libSource = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

check("index.tsx 仍保留全局 settings.section 注册", /ctx\.slots\.inject\("settings\.section"/u.test(indexSource));
check("index.tsx 新增 plugins.bundle.settings 注册", /ctx\.slots\.inject\("plugins\.bundle\.settings"/u.test(indexSource));
const detailBlock = /ctx\.slots\.inject\("plugins\.bundle\.settings"[\s\S]*?\}, WorkspaceOnlyPluginSettings\)\);/u.exec(indexSource)?.[0] ?? "";
check("插件页注册项使用 plugins.bundle.settings / workspace-only", detailBlock.includes('name: "plugins.bundle.settings"') && detailBlock.includes('id: "workspace-only"'));
check("插件页注册项复用同一个 injected 工厂", detailBlock.includes("inject: injected"));
check("插件页注册项使用 WorkspaceOnlyPluginSettings", detailBlock.includes("WorkspaceOnlyPluginSettings"));
check("wrapper 先按 subject 过滤并返回 null", /if \(!isOwnPluginBundleSubject\(subject\)\) return null;/u.test(wrapperSource));
check("wrapper 渲染现有 WorkspaceOnlySection", /<WorkspaceOnlySection \{\.\.\.section\} \/>/u.test(wrapperSource));
check("lib/client.js 同时含两个槽位名", libSource.includes("plugins.bundle.settings") && libSource.includes("settings.section"));

// --- T57：已删除组规则收进设置分区内部二级页面；主页只留入口、不内联列表 ---
check("设置主页有「已删除的组规则」入口按钮（带计数）", sectionSource.includes('t("learn.deletedEntry"') && sectionSource.includes("tombstoneCount"));
check("设置主页引用独立二级页面组件", /import \{WorkspaceOnlyDeletedGroups\} from "\.\/WorkspaceOnlyDeletedGroups\.tsx"/u.test(sectionSource));
check("二级页面由 view === \"deleted\" 条件切换（整页替换主页）", /if \(view === "deleted"\)[\s\S]{0,600}<WorkspaceOnlyDeletedGroups/u.test(sectionSource));
check("已删除列表/恢复交互只在二级页面，不在设置主页内联", deletedSource.includes('t("learn.groupRestore")') && deletedSource.includes("tombstones.map(") && !sectionSource.includes('t("learn.groupRestore")') && !sectionSource.includes('t("learn.deletedEmpty")'));
check("二级页面有返回设置按钮且恢复按行触发", deletedSource.includes('t("learn.deletedBack")') && deletedSource.includes("void restore(rule.id);") && deletedSource.includes("onBack();"));
check("二级页面读取主组件同一套 hooks/store 状态并主动刷新屏蔽列表", /useEffect\(\(\) => \{\s*void loadTombstones\(\);\s*\}, \[\]\);/u.test(deletedSource));
check("index.tsx 注入恢复与屏蔽列表刷新操作", indexSource.includes("restoreLlmGroupRule: (id: string) => controller.restoreLlmGroupRule(id)") && indexSource.includes("refreshGroupRuleTombstones: () => controller.refreshGroupRuleTombstones()"));
check("lib/client.js 含二级页面文案键与 Remote 方法名", ["learn.deletedEntry", "learn.deletedTitle", "learn.deletedBack", "learn.groupRestore", "llmGroupRuleTombstones", "restoreLlmGroupRule"].every((needle) => libSource.includes(needle)));

console.log(`${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;
