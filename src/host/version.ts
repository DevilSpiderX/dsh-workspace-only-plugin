/**
 * 插件版本（T47）：从包清单读 `version`，供审批事件的 `env_snapshot` 自证
 * 「这条记录是哪一版判的」。
 *
 * 为什么读 `package.json` 而不是写常量：版本只有一处真相（`package.json`），
 * 常量会随发版漂移，而漂移的版本号在审计里比没有更糟——它会把「旧逻辑判错」
 * 伪装成「新逻辑判错」。读取失败返回空串：审计字段允许缺失，绝不因取版本
 * 失败影响门禁（fail-safe）。
 *
 * 随 `lib/` 分发的形态：`lib/version.js` 与 `package.json` 同在包根的上两级
 * （`lib/version.js` → `../package.json`），`preserveModules` 保持目录深度不变。
 */
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";

/** 包版本（`0.0.0-unknown` = 读取失败，审计里一眼可辨）。 */
export const PLUGIN_VERSION: string = readPluginVersion();

function readPluginVersion(): string {
    try {
        const url = new URL("../package.json", import.meta.url);
        const raw = readFileSync(fileURLToPath(url), "utf8");
        const parsed = JSON.parse(raw) as {version?: unknown};
        return typeof parsed.version === "string" && parsed.version !== "" ? parsed.version : "0.0.0-unknown";
    } catch {
        return "0.0.0-unknown";
    }
}
