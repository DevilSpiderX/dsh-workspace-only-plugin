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

console.log(`${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;
