/**
 * 升级自检（任务 E3）。每次 dsh 升级后运行一次：
 *
 *   node scripts/check-compat.ts [--asar <path/to/app.asar>]
 *
 * 对正在运行的 dsh 安装探测本插件依赖的确切契约，一旦发现漂移就打印可读的
 * 差异报告——绝不静默放过。探测来源按顺序为：profile node_modules
 * （$DSH_HOME/profiles/<name>/node_modules），然后是 Desktop 的 app.asar
 * （内嵌读取器），最后是 --asar。退出码 0 表示全部探测通过。
 *
 * 探测：
 *   1. `dsh-user-approval` 结果词汇与审计配对字段形状；
 *   2. `dsh-tools` `tools/pre-execute` 决策词汇（allow/deny/ask/cancel）；
 *   3. `dsh-session` 插件记录通道（`appendPluginRecord`/`pluginRecordOf`）；
 *   4. `dsh-user-questions` 问答接缝（`user-questions/request`，NO_PROVIDER）；
 *   5. `dsh-api-remotes` 转发事件白名单（approval/request、user-questions/request）；
 *   6. `schemastery` 的 `.volatile()` 字段（E1 配置通道）；
 *   7. client 模块表请求（lib/client.js 中每个 `require()` 都必须是某个已发布
 *      client bundle 已经请求过的模块）；
 *  11. `dsh-sandbox`/`dsh-sandbox-policy` 的升权语义，任务 T1 的跳过条件依赖
 *      于此（同档位放行、严格更宽档位阶梯、`ctx.sandboxPolicy` 解析）；
 *  11b. 0.4.0-rc.2 父级升权继承：PTC 外层批准的模式经 `exec.parent.token` 传给
 *      `sandboxPolicy.resolve({parent})`，内层调用继承这个**有效模式**；插件的
 *      「官方必弹窗才跳过」判定必须同源（`src/host/escalation-gate.ts`）；
 *  12. `dsh-home-paths` 主目录解析，内置默认白名单依赖于此（非空 `$DSH_HOME`
 *      优先、空值视为未设置、波浪号展开、resolve）。
 *  12b. `dsh-office-kit` 的会话输出目录命名契约（`session-` + sha256(owner) 前
 *      24 位）与默认 `outputDirectory`，按会话内置白名单依赖于此。
 *  12c. `dsh-attachment-local` 的持久附件根 `<DSH_HOME>/attachments/v1` 与
 *      `dsh-llm` 给模型的只读文件句柄，内置只读附件豁免依赖于此。
 *  12d. `dsh-skill-filesystem` 的用户 skill 根 `<dshHome>/skills` 与
 *      `<agentsHome>/skills`，用户 skill 根全局白名单与 resourceBase 豁免依赖于此。
 *  15. `dsh-commands` 命令面（T30）：`/wo-allow` 注册依赖 definition 形状
 *      （`input.hint`/`handler`）、CommandResult 词汇（success/error）与
 *      `command/run`/`command/done` 生命周期。
 *  16. `dsh-tools` 工具注册面（T48）：二次审批工具依赖 `ctx.tools.register()`
 *      与 `when` 条件形状。
 *  17. 工作区根语义（0.3.0-rc.1）：门禁边界取 `ctx.workingDirectory.get(session)`，
 *      与 `dsh-sandbox-policy` 同一口径（包缺席时回落 `session.header.cwd`）。
 *  18. 模型目录端点（T39-fix）：0.2.3-alpha.3 起从 `remote.session.modelCatalog()`
 *      迁到 `models` 命名空间的 `catalog()`，插件双路回退。
 *  19. 插件详情页「设置」槽位（T56，0.4.0-rc.2）：`plugins.bundle.settings` 是
 *      所有 bundle 共用的 list 槽位，本插件按 subject 只在自己的 bundle 页挂设置页；
 *      0.3.x 没有该槽位，`slots.inject()` 等待不报错，因此只对 >=0.4 宿主强制检查。
 *
 * 探测按安装版本自适应：0.4.0-rc.2 及 0.3.x，旧版（0.2.2-rc.x）都要能通过，
 * 只有真正的契约漂移才报红（11b 只在出现父级继承能力的宿主上生效）。核对**尚未安装**的 dsh 时用 `--root <node_modules 目录>`
 * （显式源根，优先级最高）。
 */
import {closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";

const failures: Array<{title: string; detail: string | undefined}> = [];
const passes: string[] = [];

function record(ok: boolean, title: string, detail?: string | undefined): void {
    if (ok) passes.push(title);
    else failures.push({title, detail});
}

/** 最小 asar 读取器：返回 `path/in/asar` 处的文件文本，找不到则返回 undefined。 */
function readAsar(asarPath: string, entry: string): string | undefined {
    let handle: number | undefined;
    try {
        handle = openSync(asarPath, "r");
    } catch {
        return void 0;
    }
    try {
        const head = Buffer.alloc(16);
        readSync(handle, head, 0, 16, 0);
        const headerSize = head.readUInt32LE(4);
        const header = Buffer.alloc(headerSize);
        readSync(handle, header, 0, headerSize, 8);
        const stringSize = header.readUInt32LE(4);
        const index = JSON.parse(header.toString("utf8", 8, 8 + stringSize));
        const dataStart = 8 + headerSize;
        let node: unknown = index;
        for (const part of entry.split("/")) {
            node = ((node as {files?: Record<string, unknown>}).files ?? {})[part];
            if (node === void 0) return void 0;
        }
        if ((node as {files?: unknown}).files !== void 0) return void 0;
        const offset = dataStart + Number((node as {offset?: unknown}).offset);
        const size = Number((node as {size?: unknown}).size);
        const body = Buffer.alloc(size);
        readSync(handle, body, 0, size, offset);
        return body.toString("utf8");
    } catch {
        return void 0;
    } finally {
        closeSync(handle);
    }
}

/** 读 asar 内 `<dir>/` 下全部脚本文件（含子目录）的拼接文本，目录不存在返回 undefined。 */
function readAsarDir(asarPath: string, dir: string): string | undefined {
    let handle: number | undefined;
    try {
        handle = openSync(asarPath, "r");
    } catch {
        return void 0;
    }
    try {
        const head = Buffer.alloc(16);
        readSync(handle, head, 0, 16, 0);
        const headerSize = head.readUInt32LE(4);
        const header = Buffer.alloc(headerSize);
        readSync(handle, header, 0, headerSize, 8);
        const stringSize = header.readUInt32LE(4);
        const index = JSON.parse(header.toString("utf8", 8, 8 + stringSize));
        const dataStart = 8 + headerSize;
        let node: unknown = index;
        for (const part of dir.split("/")) {
            node = ((node as {files?: Record<string, unknown>}).files ?? {})[part];
            if (node === void 0) return void 0;
        }
        const parts: string[] = [];
        const walk = (current: {files?: Record<string, unknown>}, prefix: string): void => {
            for (const [name, child] of Object.entries(current.files ?? {})) {
                const childNode = child as {files?: Record<string, unknown>; offset?: unknown; size?: unknown};
                const path = prefix === "" ? name : `${prefix}/${name}`;
                if (childNode.files !== void 0) {
                    walk(childNode, path);
                    continue;
                }
                if (!/\.(?:m|c)?js$/.test(path)) continue;
                const offset = dataStart + Number(childNode.offset);
                const size = Number(childNode.size);
                const body = Buffer.alloc(size);
                readSync(handle as number, body, 0, size, offset);
                parts.push(`// ${path}\n${body.toString("utf8")}`);
            }
        };
        walk(node as {files?: Record<string, unknown>}, "");
        return parts.length === 0 ? void 0 : parts.join("\n");
    } catch {
        return void 0;
    } finally {
        closeSync(handle);
    }
}

/** 读目录下（含子目录）全部脚本文件的拼接文本，目录不存在返回 undefined。 */
function readDirScripts(dir: string): string | undefined {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return void 0;
    try {
        const parts: string[] = [];
        const walk = (current: string, prefix: string): void => {
            for (const entry of readdirSync(current, {withFileTypes: true})) {
                const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
                if (entry.isDirectory()) {
                    walk(join(current, entry.name), path);
                    continue;
                }
                if (!/\.(?:m|c)?js$/.test(entry.name)) continue;
                parts.push(`// ${path}\n${readFileSync(join(current, entry.name), "utf8")}`);
            }
        };
        walk(dir, "");
        return parts.length === 0 ? void 0 : parts.join("\n");
    } catch {
        return void 0;
    }
}

/**
 * 聚合 `<pkg>/lib/` 全部脚本文本。词汇存在性看守用：0.2.2-rc.3 起平台包拆多
 * chunk（如 dsh-tools 的 pre-execute 词汇在 lib/pipeline.js），只查 lib/index.js
 * 会取空集、把打包布局变化误报成契约漂移——词汇落在哪个 chunk 不是契约，存在即真。
 */
function locateLibs(pkg: string, roots: SourceRoot[]): Located | undefined {
    for (const root of roots) {
        const entry = `dsh/node_modules/@deepseek-ai/${pkg}/lib`;
        if (root.kind === "asar") {
            const text = readAsarDir(root.base, entry);
            if (text !== void 0) return {text, origin: root.base};
        } else {
            const dir = join(root.base, pkg, "lib");
            const text = readDirScripts(dir);
            if (text !== void 0) return {text, origin: dir};
        }
    }
    return void 0;
}

/** 一个候选源根（asar 归档或 node_modules 目录）。 */
interface SourceRoot {
    kind: "asar" | "dir";
    base: string;
}

/**
 * 冻结模块表里是否登记了 `id`：包根写法与 `<id>/client` 写法都算在表里
 * （0.3.0-rc.1 起官方 bundle 统一用 `<pkg>/client`，两种 specifier 解析到同一
 * 份导出）。正则带引号边界，避免 `react` 命中 `react-dom` 这类子串。
 */
function moduleTableHas(text: string, id: string): boolean {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`["'\`]${escaped}(?:/client)?["'\`]`, "u").test(text);
}

/** 可解析 `@deepseek-ai/<pkg>` 源码的候选根目录。 */
function candidateRoots(): SourceRoot[] {
    const roots: SourceRoot[] = [];
    // `--root <node_modules 目录>`：显式指定源根，放在最前（优先级最高），用于
    // 核对一份尚未安装的 dsh（源码 checkout 的 pack 产物、profile 快照等）。
    const rootArg = process.argv.indexOf("--root");
    const explicitRoot = rootArg >= 0 ? process.argv[rootArg + 1] : void 0;
    if (typeof explicitRoot === "string" && explicitRoot !== "" && existsSync(join(explicitRoot, "@deepseek-ai"))) {
        roots.push({kind: "dir", base: join(explicitRoot, "@deepseek-ai")});
    }
    const asarArg = process.argv.indexOf("--asar");
    const explicit = asarArg >= 0 ? process.argv[asarArg + 1] : void 0;
    const asars = [
        explicit,
        process.env.DSH_ASAR,
        join(homedir(), "AppData", "Local", "Programs", "DeepSeek Harness", "resources", "app.asar"),
        "C:\\Program Files\\DeepSeek Harness\\resources\\app.asar",
        "D:\\Program Files\\DeepSeek Harness\\resources\\app.asar",
        "E:\\Program Files\\DeepSeek Harness\\resources\\app.asar",
        "C:\\Programs\\DeepSeek Harness\\resources\\app.asar",
        "D:\\Programs\\DeepSeek Harness\\resources\\app.asar",
        "E:\\Programs\\DeepSeek Harness\\resources\\app.asar",
        "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar"
    ].filter((value): value is string => typeof value === "string" && value !== "");
    for (const asar of asars) if (existsSync(asar)) roots.push({kind: "asar", base: asar});
    const dshHome = process.env.DSH_HOME ?? join(homedir(), ".dsh");
    const profiles = join(dshHome, "profiles");
    if (existsSync(profiles)) {
        for (const name of readdirSync(profiles)) {
            const modules = join(profiles, name, "node_modules", "@deepseek-ai");
            if (existsSync(modules)) roots.push({kind: "dir", base: modules});
        }
    }
    return roots;
}

/** 定位到的打包源文件。 */
interface Located {
    text: string;
    origin: string;
}

/** 在所有候选根目录中定位一个打包的源文件。 */
function locate(pkg: string, file: string, roots: SourceRoot[]): Located | undefined {
    for (const root of roots) {
        const entry = `dsh/node_modules/@deepseek-ai/${pkg}/${file}`;
        if (root.kind === "asar") {
            const text = readAsar(root.base, entry);
            if (text !== void 0) return {text, origin: root.base};
        } else {
            const path = join(root.base, pkg, file);
            if (existsSync(path) && statSync(path).isFile()) return {text: readFileSync(path, "utf8"), origin: path};
        }
    }
    return void 0;
}

function main(): void {
    const roots = candidateRoots();
    if (roots.length === 0) {
        console.error("check-compat: no dsh installation found — pass --asar <path/to/app.asar> or set DSH_HOME/DSH_ASAR");
        process.exit(1);
    }
    console.log(`check-compat: ${roots.length} source root(s): ${roots.map((root) => root.base).join(", ")}`);

    // 1. dsh-user-approval：封闭结果词汇 + 审计配对字段形状。
    {
        const found = locate("dsh-user-approval", "lib/index.js", roots);
        if (found === void 0) {
            record(false, "dsh-user-approval present", "package not found in any source root");
        } else {
            const expected = ["allowed-once", "rejected", "cancelled", "unavailable"];
            const missing = expected.filter((outcome) => !found.text.includes(`"${outcome}"`));
            record(missing.length === 0, "approval outcome vocabulary", missing.length === 0 ? void 0 : `OUTCOMES drifted: ${missing.map((value) => JSON.stringify(value)).join(", ")} no longer appears in ${found.origin}`);
            const shapes = ['session.append("approval/asked"', 'session.append("approval/decided"', "toolName", "outcome"];
            const gone = shapes.filter((needle) => !found.text.includes(needle));
            record(gone.length === 0, "approval audit pair shape", gone.length === 0 ? void 0 : `audit fields drifted: ${gone.join(", ")} missing in ${found.origin}`);
            record(found.text.includes("ApprovalRequestId"), "ApprovalRequestId export", "ApprovalRequestId is gone; update lib/approval-compat.js");
        }
    }

    // 2. dsh-tools：pre-execute 决策词汇（聚合 lib/ 全部 chunk——0.2.2-rc.3 起
    //    词汇在 lib/pipeline.js，只查 index.js 会把拆包误报成漂移）。
    {
        const found = locateLibs("dsh-tools", roots);
        if (found === void 0) {
            record(false, "dsh-tools present", "package lib/ not found in any source root");
        } else {
            const shapes = ['kind: "allow"', 'kind: "deny"', 'gate.kind === "ask"', 'decision.kind === "cancel"', '"tools/pre-execute"'];
            const gone = shapes.filter((needle) => !found.text.includes(needle));
            record(gone.length === 0, "pre-execute decision vocabulary", gone.length === 0 ? void 0 : `pre-execute contract drifted in ${found.origin}: missing ${gone.join(", ")}`);
        }
    }

    // 3. 插件记录通道。0.2.3-alpha.3 起 `@deepseek-ai/dsh-session` 不再是插件、
    //    只留事件与类型定义；`appendPluginRecord`/`pluginRecordOf` 随 Session 实现
    //    搬进 `@deepseek-ai/dsh-session-store`。两处都探、按安装版本自适应：
    //    新版查 session-store，旧版（无该包）回落 dsh-session。
    {
        const store = locateLibs("dsh-session-store", roots);
        const session = locateLibs("dsh-session", roots);
        const channel = store ?? session;
        if (channel === void 0) {
            record(false, "plugin-record channel", "neither dsh-session-store nor dsh-session found in any source root");
        } else {
            const shapes = ["appendPluginRecord", "pluginRecordOf", "isPluginRecordType"];
            const gone = shapes.filter((needle) => !channel.text.includes(needle));
            record(gone.length === 0, "plugin-record channel", gone.length === 0 ? void 0 : `plugin-record API drifted in ${channel.origin}: missing ${gone.join(", ")} — lib/session-state.js must be revisited (0.3 moved these into @deepseek-ai/dsh-session-store)`);
            record(channel.text.includes("ignorable"), "ignorable plugin records", `the ignorable envelope marker is gone from ${channel.origin}; plugin records stop being readable`);
        }
        if (session !== void 0) {
            const events = ['"sandbox/mode"', '"approval/asked"', '"approval/decided"'];
            const goneEvents = events.filter((needle) => !session.text.includes(needle));
            record(goneEvents.length === 0, "known session event types", goneEvents.length === 0 ? void 0 : `session event vocabulary drifted in ${session.origin}: missing ${goneEvents.join(", ")}`);
        }
    }

    // 4. dsh-user-questions：三键门禁所依托的问答接缝。
    {
        const found = locate("dsh-user-questions", "lib/index.js", roots);
        if (found === void 0) {
            record(false, "dsh-user-questions present", "package not found — the three-choice question degrades to the system dialog fallback");
        } else {
            const shapes = ['"user-questions/request"', '"NO_PROVIDER"', "async ask(request)", "askTimed"];
            const gone = shapes.filter((needle) => !found.text.includes(needle));
            record(gone.length === 0, "user-questions ask seam", gone.length === 0 ? void 0 : `question seam drifted in ${found.origin}: missing ${gone.join(", ")}`);
        }
    }

    // 5. dsh-api-remotes：双向使用的转发事件白名单。
    {
        const found = locate("dsh-api-remotes", "lib/types/remote-events.js", roots) ?? locate("dsh-api-remotes", "lib/index.js", roots);
        if (found === void 0) {
            record(false, "dsh-api-remotes present", "forwarded-event allowlist not found — client question/answer routing cannot be verified");
        } else {
            const has = (names: readonly string[]): boolean => names.some((needle) => found.text.includes(needle));
            const ok = has(["'approval/request'", '"approval/request"']) && has(["'user-questions/request'", '"user-questions/request"']);
            record(ok, "forwarded-event allowlist", ok ? void 0 : `approval/request or user-questions/request dropped from the allowlist in ${found.origin}; host→client asking breaks`);
        }
    }

    // 6. schemastery：volatile 配置字段（任务 E1）。
    {
        const found = locate("schemastery", "lib/index.mjs", roots) ?? locate("schemastery", "lib/index.cjs", roots);
        if (found === void 0) {
            record(false, "schemastery present", "package not found in any source root");
        } else {
            record(found.text.includes("volatile"), "volatile() config fields", "schemastery lost .volatile(); the E1 configuration channel must be revisited");
        }
    }

    // 8. client 模块表：插件 bundle 的每个 `require()` 目标都必须在冻结的浏览器
    //    模块表里（`dsh-client-web` 的 `PLATFORM_MODULES` + 声明的
    //    `dsh.client.external`），否则插件激活被拒。
    //
    //    0.3.0-rc.1 起判据换源：官方 client bundle 改用 `<pkg>/client` specifier
    //    （`client-packages-dynamic-plugins`），"已发布 bundle 请求过该 id" 的
    //    基线抓取会取空集；而插件产物是 oxc 全压缩，`factory: (require)` 的参数名
    //    被 mangle 成 `e`，`require("...")` 正则在自家产物上也取空集（空真通过）。
    //    因此新版直接对模块表真源做**确定性 id 清单**核对：插件只请求
    //    react / react/jsx-runtime / @deepseek-ai/dsh-client-ui-primitives，
    //    逐个在模块表文本里找（包根或 `<id>/client` 两种写法都算在表里）。
    //    旧安装（无 `dsh-client-web`）回落原来的基线判据。
    {
        const table = locateLibs("dsh-client-web", roots);
        if (table !== void 0) {
            const requested = ["react", "react/jsx-runtime", "@deepseek-ai/dsh-client-ui-primitives"];
            const missing = requested.filter((id) => !moduleTableHas(table.text, id));
            record(missing.length === 0, "client module table requests", missing.length === 0 ? void 0 : `the frozen platform module table in ${table.origin} does not list ${missing.map((value) => JSON.stringify(value)).join(", ")} — lib/client.js cannot resolve it (vite external whitelist must match)`);
        } else {
            const baselineOwners = ["dsh-client-ui-layout", "dsh-client-ui-chat", "dsh-client-locale", "dsh-client-ui-conversation"];
            const baseline = new Set<string>();
            for (const pkg of baselineOwners) {
                const found = locate(pkg, "lib/client.js", roots);
                if (found === void 0) continue;
                for (const match of found.text.matchAll(/require\(["'`]([^"'`]+)["'`]\)/g)) baseline.add(match[1]);
            }
            const mine = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
            const requested = [...mine.matchAll(/require\(["'`]([^"'`]+)["'`]\)/g)].map((match) => match[1]);
            const unknown = requested.filter((spec) => !baseline.has(spec));
            record(baseline.size > 0 && unknown.length === 0, "client module table requests", baseline.size === 0 ? "no shipped client bundle found to derive the platform seed baseline" : unknown.length === 0 ? void 0 : `lib/client.js requires ${unknown.map((value) => JSON.stringify(value)).join(", ")} which no shipped client bundle requests — likely absent from the frozen platform module table (dsh-client-modules README: PLATFORM_MODULES + dsh.client.external)`);
        }
    }

    // 11. dsh-sandbox / dsh-sandbox-policy 升权语义（任务 T1）：同档位不弹窗放行、
    //     严格更宽档位阶梯，以及跳过条件用来解析当前档位的 policy 服务。
    {
        const found = locate("dsh-sandbox", "lib/index.js", roots);
        const policy = locate("dsh-sandbox-policy", "lib/index.js", roots);
        if (found === void 0) {
            record(false, "escalation semantics (T1)", "dsh-sandbox not found in any source root — the T1 skip condition cannot be verified");
        } else {
            // 0.3.0-rc.1 把首行扩成 `mode === effectiveMode || WIDER_MODES[mode].includes(effectiveMode)`
            // （更窄的请求同样零弹窗），因此只钉「同档位比较 + 返回当前档位」这一语义。
            const shapes = ["WIDER_MODES", "ESCALATION_TARGETS", "mode === effectiveMode", "return effectiveMode", "validateEscalationArgs"];
            const policyShapes = policy === void 0 ? ['"sandboxPolicy" service'] : ['super(ctx, "sandboxPolicy")', "overrideOf"];
            const gone = [...shapes.filter((needle) => !found.text.includes(needle)), ...(policy === void 0 ? policyShapes : policyShapes.filter((needle) => !policy.text.includes(needle)))];
            record(gone.length === 0, "escalation semantics (T1)", gone.length === 0 ? void 0 : `escalation contract drifted: missing ${gone.join(", ")} — re-verify the lib/index.js skip condition before trusting it`);
        }
    }

    // 11b. 0.4.0-rc.2 父级升权继承：PTC（run_code）把外层获批的升级登记在
    //      执行令牌上（`registerExecutionMode`），内层工具调用把 `exec.parent.token`
    //      传给 `sandboxPolicy.resolve({parent})`，有效模式取父级已登记的模式。
    //      内层若再带「不宽于这个有效模式」的 sandbox_permissions，官方
    //      `approveEscalation` 不再弹窗；插件不能再拿会话 standing mode 去判断
    //      「官方必然弹窗」，否则会静默跳过三键门禁（T55 回归）。
    //      老宿主没有这组能力：跳过而不报红。
    {
        const policy = locateLibs("dsh-sandbox-policy", roots);
        const inherited = policy !== undefined && policy.text.includes("registerExecutionMode");
        if (!inherited) {
            console.log("  note: parent-inherited escalation absent — pre-0.4 host; the gate keeps the standing-mode rule");
        } else {
            const shapes = ["registerExecutionMode", "executionModeOverrides", "parentMode", "request.parent"];
            const gone = shapes.filter((needle) => !policy.text.includes(needle));
            record(gone.length === 0, "parent-inherited escalation (0.4)", gone.length === 0 ? void 0 : `parent-inherited escalation contract drifted in ${policy.origin}: missing ${gone.join(", ")} — re-verify src/host/escalation-gate.ts passes exec.parent?.token into sandboxPolicy.resolve`);
        }
    }

    // 12. dsh-home-paths 主目录解析（内置默认白名单以同样方式解析 harness
    //     主目录与共享 agents 根）：非空环境变量优先、空值视为未设置、`~`
    //     写法会展开，最终结果解析为绝对路径。
    {
        const found = locate("dsh-home-paths", "lib/index.js", roots);
        if (found === void 0) {
            record(false, "home resolution (builtin whitelist)", "dsh-home-paths not found in any source root — the builtinAlwaysDirs home resolution cannot be verified");
        } else {
            const shapes = [
                "function resolveDshHome(",
                "function resolveAgentsHome(",
                "function expandHomePath(",
                "const AGENTS_HOME_ENV = \"DSH_AGENTS_HOME\"",
                "fromEnv.trim().length > 0",
                "return resolve(expandHomePath("
            ];
            const gone = shapes.filter((needle) => !found.text.includes(needle));
            record(gone.length === 0, "home resolution (builtin whitelist)", gone.length === 0 ? void 0 : `home-path contract drifted in ${found.origin}: missing ${gone.join(", ")} — re-verify lib/scanner.js builtinAlwaysDirs before trusting the built-in whitelist`);
        }
    }

    // 12b. dsh-office-kit 的按会话输出目录契约：内置白名单的 office-kit 条目
    //      按 ownerDirectory(owner) 推导路径，必须与宿主的哈希形状与默认输出根一致。
    {
        const found = locateLibs("dsh-office-kit", roots);
        if (found === void 0) {
            record(false, "office-kit output naming (session whitelist)", "dsh-office-kit not found in any source root — the session-scoped office-kit whitelist cannot be verified");
        } else {
            const checks: Array<[RegExp, string]> = [
                [/session-\$\{\s*createHash\(\s*["']sha256["']\s*\)\s*\.update\(\s*owner\s*\)\s*\.digest\(\s*["']hex["']\s*\)\s*\.slice\(\s*0\s*,\s*24\s*\)\s*\}/u, "ownerDirectory sha256 slice expression"],
                [/dshHomePath\(\s*["']office-kit["']\s*,\s*["']outputs["']\s*\)/u, "dshHomePath('office-kit', 'outputs') default"]
            ];
            const gone = checks.filter(([pattern]) => !pattern.test(found.text)).map(([, name]) => name);
            record(gone.length === 0, "office-kit output naming (session whitelist)", gone.length === 0 ? void 0 : `office-kit output layout drifted in ${found.origin}: missing ${gone.join(", ")} — re-verify src/host/scanner.ts officeKitSessionOutputDir before trusting the session-scoped whitelist`);
        }
    }

    // 12c. 附件存储：内置只读附件豁免依赖 `<DSH_HOME>/attachments/v1` 这个根，
    //      以及模型仍会收到该根下的只读文件句柄（dsh-llm 的 fileHandleText）。
    {
        const store = locateLibs("dsh-attachment-local", roots);
        const llm = locateLibs("dsh-llm", roots);
        if (store === void 0 || llm === void 0) {
            record(false, "attachment store root (builtin read-only whitelist)", `${store === void 0 ? "dsh-attachment-local" : "dsh-llm"} not found in any source root — the read-only attachment whitelist cannot be verified`);
        } else {
            const checks: Array<[boolean, string]> = [
                [/this\.root\s*=\s*join\(dshHome,\s*["']attachments["']\s*,\s*["']v1["']\s*\)/u.test(store.text), "root = join(dshHome, 'attachments', 'v1')"],
                [llm.text.includes("verbatim read-only copy saved at"), "fileHandleText read-only saved-path handle"]
            ];
            const gone = checks.filter(([ok]) => !ok).map(([, name]) => name);
            record(gone.length === 0, "attachment store root (builtin read-only whitelist)", gone.length === 0 ? void 0 : `attachment contract drifted in ${store.origin}: missing ${gone.join(", ")} — re-verify src/host/scanner.ts builtinAttachmentDir / builtinReadOnlyAllows before trusting the read-only attachment whitelist`);
        }
    }

    // 12d. 用户 skill 根：内置全局白名单的 `<DSH_HOME>/skills` 与
    //      `<DSH_AGENTS_HOME>` 依赖 skill-filesystem 继续扫描这两个用户根。
    {
        const found = locateLibs("dsh-skill-filesystem", roots);
        if (found === void 0) {
            record(false, "user skill roots (builtin whitelist)", "dsh-skill-filesystem not found in any source root — the user skill whitelist cannot be verified");
        } else {
            const checks: Array<[RegExp, string]> = [
                [/path:\s*join\(this\.dshHome,\s*["']skills["']\),\s*source:\s*["']user-dsh["']/u, "join(this.dshHome, 'skills') as user-dsh"],
                [/path:\s*join\(this\.agentsHome,\s*["']skills["']\),\s*source:\s*["']user-agents["']/u, "join(this.agentsHome, 'skills') as user-agents"]
            ];
            const gone = checks.filter(([pattern]) => !pattern.test(found.text)).map(([, name]) => name);
            record(gone.length === 0, "user skill roots (builtin whitelist)", gone.length === 0 ? void 0 : `user skill roots drifted in ${found.origin}: missing ${gone.join(", ")} — re-verify src/host/scanner.ts builtinAlwaysDirs before trusting the user skill whitelist`);
        }
    }

    // 13. T13 通知挂载面契约：徽章所在的会话标题 actions 槽位（紧跟子代理目录
    //     下拉之后）与徽章点击跳转所用的 uiWorkspace.openSession 导航（子代理
    //     目标必须是其 SubagentAddress——见 AGENTS.md）。T19：toast 的
    //     shell.overlay 浮层面随 toast 一并移除，不再看守。
    {
        const conversation = locate("dsh-client-ui-conversation", "lib/client.js", roots);
        const workspace = locate("dsh-client-ui-workspace", "lib/client.js", roots);
        const checks: Array<[found: Located | undefined, needle: string, why: string]> = [
            [conversation, "conversation.session.header.actions", "the header badge seat is gone — the T13 badge registration in lib/client.js must be revisited"],
            [workspace, "openSession", "uiWorkspace.openSession is gone — the T13 badge click-through must be revisited"]
        ];
        const gone = checks.filter(([found, needle]) => found === void 0 || !found.text.includes(needle));
        record(gone.length === 0, "notice surface contracts (T13)", gone.length === 0 ? void 0 : `T13 contract drifted: ${gone.map(([found, needle, why]) => `${found === void 0 ? "package missing" : `no ${needle}`} — ${why}`).join("; ")}`);
    }
    // 14. 共享 UI 原语在冻结模块表里。0.3.0-rc.1 的模块表是显式清单
    //     （`dsh-client-web` 的 `PLATFORM_MODULES` 内置 `@deepseek-ai/dsh-client-ui-primitives`；
    //     ui-primitives 自身以 `immediately: true` 的动态 Client 包登记），因此
    //     直接查模块表文本。旧安装回落「某个已发布 bundle 请求过该 id」。
    {
        const table = locateLibs("dsh-client-web", roots);
        if (table !== void 0) {
            const seeded = moduleTableHas(table.text, "@deepseek-ai/dsh-client-ui-primitives");
            record(seeded, "shared UI primitive seed", seeded ? void 0 : `${table.origin} does not seed @deepseek-ai/dsh-client-ui-primitives in the frozen module table — the plugin controls cannot resolve it`);
        } else {
            const owners = ["dsh-client-ui-layout", "dsh-client-ui-chat", "dsh-client-locale", "dsh-client-ui-conversation", "dsh-client-ui-workspace"];
            let seeded = false;
            for (const pkg of owners) {
                const found = locate(pkg, "lib/client.js", roots);
                if (found === void 0) continue;
                if (found.text.includes("@deepseek-ai/dsh-client-ui-primitives")) {
                    seeded = true;
                    break;
                }
            }
            record(seeded, "shared UI primitive seed", seeded ? void 0 : "no shipped client bundle requests @deepseek-ai/dsh-client-ui-primitives — the shared UI primitives are missing from the frozen module table and the plugin controls cannot resolve them");
        }
    }

    // 15. dsh-commands 命令面（T30）：`/wo-allow` 走 `commands` 服务注册，
    //     依赖 definition 形状（`input.hint`/`handler`）、CommandResult 的
    //     success/error 词汇，以及 `command/run`/`command/done` 生命周期日志
    //     （平台已知事件，不是裸自定义事件）。
    {
        const found = locateLibs("dsh-commands", roots);
        if (found === void 0) {
            record(false, "command surface (T30)", "dsh-commands lib/ not found in any source root — the /wo-allow command registration cannot be verified");
        } else {
            const shapes = ['"command/run"', '"command/done"', "rawInput", 'kind: "success"', 'kind: "error"'];
            const gone = shapes.filter((needle) => !found.text.includes(needle));
            record(gone.length === 0, "command surface (T30)", gone.length === 0 ? void 0 : `command contract drifted in ${found.origin}: missing ${gone.join(", ")} — re-verify the wo-allow registration in lib/index.js before trusting it`);
        }
    }

    // 16. dsh-tools 工具注册面（T48 / 0.3.0-rc.1 适配）：二次审批工具走
    //     `ctx.tools.register()`，definition 的 `output.render` 是注册期的硬校验。
    //     注册期的**条件注册**（0.2.x 的 `{when}`）在 0.3.0-rc.1 被移除
    //     （`tool-registry-roots`：step-time 工具条件改为「由 provider 按 Agent
    //     提供」），本插件因此改成「按开关动态注册/撤销」。所以这里接受两种形态：
    //     旧版的 when 词汇（"cannot resolve availability of tool"）或新版的
    //     单参注册（`register(tool) {`）——两种都不是契约漂移，缺了才报红。
    //     词汇探测同样聚合 lib/ 全部 chunk（拆包布局不是契约）。
    {
        const found = locateLibs("dsh-tools", roots);
        if (found === void 0) {
            record(false, "tool registration surface (T48)", "dsh-tools lib/ not found in any source root — the second-opinion tool registration cannot be verified");
        } else {
            const shapes = ["output.render", "isConcurrencySafe", '"ABORTED_BEFORE_DISPATCH"'];
            const gone = shapes.filter((needle) => !found.text.includes(needle));
            const conditional = found.text.includes("cannot resolve availability of tool");
            const singleParam = /register\(\w+\)\s*\{/u.test(found.text);
            record(gone.length === 0 && (conditional || singleParam), "tool registration surface (T48)", gone.length > 0 ? `tool registration contract drifted in ${found.origin}: missing ${gone.join(", ")} — re-verify lib/second-opinion-tool.js against ctx.tools.register()` : conditional || singleParam ? void 0 : `${found.origin} exposes neither the conditional-registration vocabulary (0.2.x when) nor a single-parameter register(tool) — ctx.tools.register() shape changed again`);
        }
    }

    // 17. 工作区根语义（0.3.0-rc.1）：门禁边界必须与平台同一口径。
    //     平台自 0.3 起以 `ctx.workingDirectory.get(session)` 为会话当前目录
    //     （`workspace-root/change` 可移动），`session.header.cwd` 只是创建时的
    //     原始项目；`dsh-sandbox-policy` 的写法是 `workingDirectory.get(session) ?? header.cwd`。
    //     本插件的 `workspaceRootOf` 同款。包不存在（旧安装）时门禁回落到
    //     `header.cwd`，与旧行为一致——记为通过并说明。
    {
        const found = locateLibs("dsh-working-directory", roots);
        if (found === void 0) {
            record(true, "working root surface", void 0);
            console.log("  note: dsh-working-directory absent — the gate falls back to session.header.cwd");
        } else {
            const gone = ["workingDirectory", "get(session"].filter((needle) => !found.text.includes(needle));
            record(gone.length === 0, "working root surface", gone.length === 0 ? void 0 : `working-directory contract drifted in ${found.origin}: missing ${gone.join(", ")} — re-verify workspaceRootOf in lib/index.js (0.3 gate root must follow the Session's working directory)`);
        }
    }

    // 18. 模型目录端点（任务 T39-fix）：0.2.3-alpha.3 起从
    //     `remote.session.modelCatalog()` 搬到 `models` 命名空间的 `catalog()`。
    //     插件双路回退（先 models 再 session），两处都没有才算断——那时设置页的
    //     模型下拉只剩「跟随当前模型」。
    {
        const models = locateLibs("dsh-api-settings-controller", roots);
        const legacy = locateLibs("dsh-api-session-controller", roots);
        const hasModels = models !== void 0 && models.text.includes("catalog") && (models.text.includes("'models'") || models.text.includes('"models"'));
        const hasLegacy = legacy !== void 0 && legacy.text.includes("modelCatalog");
        record(hasModels || hasLegacy, "model catalog endpoint", hasModels || hasLegacy ? void 0 : "neither models/catalog nor session/modelCatalog is present — the settings sheet can only offer 「跟随当前模型」 (lib/model-catalog.js contract)");
    }

    // 19. 插件详情页「设置」槽位（T56）：0.4.0-rc.2 的 bundle 详情页在 Settings
    //     tab 提供 `plugins.bundle.settings`（list/root，owner props 带 subject），
    //     本插件用它把设置页挂进 Plugins → Workspace Only → 设置。0.3.x 没有这个
    //     槽位；客户端 `ctx.slots.inject()` 对未声明槽位只等待、不抛错，所以只在
    //     plugin-manager 版本 >=0.4 时要求它存在；旧宿主只记 note。
    {
        const manager = locateLibs("dsh-client-ui-plugin-manager", roots);
        if (manager === undefined) {
            console.log("  note: dsh-client-ui-plugin-manager absent — the plugin-detail settings slot cannot be verified");
        } else {
            const manifest = locate("dsh-client-ui-plugin-manager", "package.json", roots);
            let version: string | undefined;
            try {
                const parsed = manifest === undefined ? undefined : JSON.parse(manifest.text) as {version?: unknown};
                if (typeof parsed?.version === "string") version = parsed.version;
            } catch {
                // 畸形/缺失 manifest 按未知版本处理：不误报红。
            }
            const match = version === undefined ? null : /^(\d+)\.(\d+)\./u.exec(version);
            const needsSlot = match !== null && (Number(match[1]) > 0 || Number(match[2]) >= 4);
            if (needsSlot) {
                const ok = manager.text.includes("plugins.bundle.settings");
                record(ok, "plugin detail settings slot (T56)", ok ? void 0 : `the plugin-detail settings slot is missing from ${manager.origin} — the Workspace Only settings page cannot appear in Plugins → Workspace Only → Settings on this host`);
            } else {
                console.log(`  note: pre-0.4 host (dsh-client-ui-plugin-manager ${version ?? "unknown"}) has no plugins.bundle.settings — the client registration stays inert`);
            }
        }
    }

    for (const title of passes) console.log(`PASS  ${title}`);
    for (const failure of failures) {
        console.log(`FAIL  ${failure.title}`);
        console.log(`      ${failure.detail}`);
    }
    console.log(`${passes.length}/${passes.length + failures.length} probes passed`);
    if (failures.length > 0) {
        console.log("check-compat: dsh drifted from the verified contracts — see the differences above before trusting the gate.");
        process.exitCode = 1;
    }
}

main();
