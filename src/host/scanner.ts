import {createHash} from "node:crypto";
import {homedir, tmpdir} from "node:os";
import {join, posix, win32} from "node:path";
import {classifyShape, expandPowerShellAssignments, hasHardPathShape, isRegexShapedText, parseShellWordsWithOrigin, shapeSignature} from "./shell-syntax.ts";
import type {ShellDialect} from "./shell-syntax.ts";

/**
 * Workspace Only 词法路径扫描器 —— 门禁的纯、零依赖核心。这里的一切都是对工具
 * 参数的静态分析：哪些调用引用了会话工作区根之外的路径。shell 命令文本经
 * `shell-syntax.ts` 的语法层切词（引号/注释/重定向/角色标注），正则字面量与
 * 模式参数位按语法事实豁免；无法识别的结构一律回落到本文件的保守词法判定
 * （fail-closed：不确定就当路径候选）。
 *
 * Windows 是一等公民（任务 A）：盘符与 UNC 绝对路径、反斜杠分隔符、`..\` 逃逸
 * 与 POSIX 写法被完全同等地识别，只要任意一侧看起来像 Windows 路径，包含判定
 * 就采用 `path.win32` 语义（大小写不敏感），因此在任何宿主平台上裁决都正确。
 */

/** `path.win32`/`path.posix` 的公共形状（两侧同构）。 */
type PathModule = typeof win32;

/** 单个参数所引用的一条路径：路径（已做家目录展开）、参数标签、是否在工作区外，以及逃逸原因。 */
export interface PathEntry {
    readonly path: string;
    readonly what: string;
    readonly outside: boolean;
    readonly reason?: string;
    /** 学习层形态签名（仅 shell 词条目携带，见 `shell-syntax.ts` 的 `shapeSignature`）。 */
    readonly shapeSig?: string | undefined;
    /**
     * 命中分支的**稳定词汇**（T47）：判定落在哪个 `if` 上。用于审批事件
     * 「一行自证误判」——中文 `reason` 会被改写、措辞不承载分支信息。
     * 只标注、不改判定：所有分支的返回值与之前完全一致。
     */
    readonly rule?: string | undefined;
    /** 判定数据源（T47）：`ast` / `lexical` / `tool-arg` / `search-pattern` / `generic`。 */
    readonly scanSource?: string | undefined;
}

/**
 * 扫描器规则集版本（T47）：**判定逻辑发生任何语义变更都必须 bump**。
 * 审批事件把它写进 `env_snapshot`，回放时才能判断「这条记录是旧逻辑判的」——
 * 没有它，修复后用新逻辑重算旧记录会得出错误的"当时本应放行"结论。
 */
export const SCANNER_RULESET = "t49";

/**
 * 路径命中分支的稳定词汇（T47，进 `approval_events.hit_rule`）。
 * 命名即判据：`outside-*` 是工作区外维度，`sensitive-*` 是敏感文件名维度，
 * `deny-*`/`no-agent` 是门禁更早的短路分支（见 `index.ts`）。
 */
export const PATH_RULE = Object.freeze({
    /** token 以 `/`、盘符或 UNC 开头 —— 绝对路径。 */
    absolute: "outside-absolute",
    /** `..` 逃逸。 */
    escape: "outside-escape",
    /** 家目录写法（`~`、`$HOME`、`%USERPROFILE%`）。 */
    home: "outside-home",
    /** 相对路径解析后落在工作区外（`pathEntry` 的兜底分支）。 */
    relative: "outside-relative",
    /** realpath 复核发现符号链接逃逸。 */
    symlink: "outside-symlink",
    /** search 工具的 pattern 参数被判为绝对/逃逸。 */
    pattern: "outside-pattern",
    /** 泛化扫描（`scanAllTools`）命中。 */
    generic: "outside-generic",
    /** 敏感文件名命中。 */
    sensitive: "sensitive-name"
} as const);

/** 一次工具调用的词法输入面（`arguments` 是未校验的 JSON 值，窄化在扫描器内部完成）。 */
export interface ToolCall {
    readonly name: string;
    readonly arguments?: unknown;
}

/** 任务 T4 敏感文件判定的配置面（来自 Config 校验后的值）。 */
export interface SensitiveConfig {
    readonly patterns?: readonly string[] | undefined;
    readonly allowPatterns?: readonly string[] | undefined;
    readonly alwaysPatterns?: readonly string[] | undefined;
}

/** 敏感文件命中的 pattern 与原因。 */
export interface SensitiveHit {
    readonly pattern: string;
    readonly reason: string;
}

/** `C:\` / `C:/` 盘符绝对路径，任意大小写字母。 */
const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;
/** `\\server\share` UNC 绝对路径。 */
const UNC_ABSOLUTE = /^\\\\/;
/** `~`、`~\user`、`~/x` 家目录展开（任意写法）。 */
const HOME_PREFIX = /^~/;
/** 任意 `..\` / `../` 片段，无论出现在 token 的哪个位置。 */
const DOTDOT_SEGMENT = /\.\.[\\/]/;
/** Windows 形态：盘符、UNC，或任意反斜杠。 */
const WINDOWS_SHAPE = (value: string): boolean => DRIVE_ABSOLUTE.test(value) || UNC_ABSOLUTE.test(value) || value.includes("\\");

/**
 * MSYS/Cygwin 盘符写法（任务 T41）：`/c/Code`、`/cygdrive/c/Code` —— 单字母
 * 段后必须结束或接 `/`。Git for Windows 的 bash 把 `C:\Code` 呈现成 `/c/Code`，
 * 与白名单里的盘符写法是**同一位置的两种拼写**，必须能互相命中（否则白名单
 * 永不生效、每次都弹卡片）。
 *
 * 只有**单字母**一级段才算盘符：`/etc`、`/usr` 这类多字母段保持 POSIX 语义
 * （Git for Windows 把 `C:\Program Files` 呈现为 `/c/Program Files`，`/etc`
 * 则是 MSYS 自己的 POSIX 根，两者不可混）。
 */
const MSYS_DRIVE = /^\/(?:cygdrive\/)?([A-Za-z])(?=\/|$)/i;

/**
 * 把 MSYS 盘符写法归一为盘符写法（`/c/Code/x` → `C:\Code\x`，`/cygdrive/c/x`
 * 同理，裸 `/c` → `C:\`）。非 MSYS 形态原样返回。
 *
 * **调用方必须自行判定上下文**（宿主是 Windows、或对侧是盘符形态）：在真正的
 * POSIX 主机上 `/c/Code` 是根下的 `c` 目录，归一会把它错误地折叠成盘符根。
 * 因此本函数是纯的、不含平台判断，闸门放在调用点。
 */
export function toWindowsSpelling(value: string): string {
    const match = MSYS_DRIVE.exec(value);
    if (match === null) return value;
    const drive = (match[1] ?? "").toUpperCase();
    const rest = value.slice(match[0].length).replace(/\//g, "\\");
    return rest === "" ? `${drive}:\\` : `${drive}:${rest}`;
}

/**
 * 扫描器在判定前会展开的家目录写法（任务 T3）：POSIX 的 `~` 与
 * `$HOME`/`${HOME}`，cmd 的 `%USERPROFILE%`/`%HOMEPATH%`，以及 PowerShell 的
 * `$env:USERPROFILE`/`$env:HOMEPATH`。写法必须到此结束或后接分隔符，
 * 这样 `~user` 或 `$HOMEDIR` 不会被误读。
 */
const HOME_SPELLINGS: ReadonlyArray<{re: RegExp; envKey: string | undefined}> = [
    {re: /^~(?=$|[\\/])/i, envKey: void 0},
    {re: /^\$\{?HOME\}?(?=$|[\\/])/i, envKey: void 0},
    {re: /^%USERPROFILE%(?=$|[\\/])/i, envKey: "USERPROFILE"},
    {re: /^%HOMEPATH%(?=$|[\\/])/i, envKey: void 0},
    {re: /^\$env:USERPROFILE(?=$|[\\/])/i, envKey: "USERPROFILE"},
    {re: /^\$env:HOMEPATH(?=$|[\\/])/i, envKey: void 0}
];

/** 环境变量面：`process.env` 或显式传入的替身（smoke/测试）。 */
export type EnvVars = Readonly<Record<string, string | undefined>>;

/**
 * 把一种家目录写法展开为真实用户家目录路径；若值不是家目录形态或家目录无法
 * 解析则返回 `undefined`（任务 T3）。所有写法统一到同一个根：`env.HOME`，
 * 其次 `env.USERPROFILE`，再其次真实环境的 `os.homedir()`。`%HOMEPATH%` 是盘符
 * 相对片段，映射到同一个完整家目录。显式传入的 `env` 若缺 HOME/USERPROFILE
 * 则返回 `undefined` —— 这是门禁保持按外部判定的 fail-safe（决策 D3）。
 */
export function expandHomeSpelling(value: string, env: EnvVars = process.env): string | undefined {
    if (value === "") return void 0;
    const spelling = HOME_SPELLINGS.find((entry) => entry.re.test(value));
    if (spelling === void 0) return void 0;
    const home = (spelling.envKey === void 0 ? void 0 : env?.[spelling.envKey]) ?? env?.HOME ?? env?.USERPROFILE ?? (env === process.env ? homedir() : void 0);
    if (typeof home !== "string" || home === "") return void 0;
    const rest = value.replace(spelling.re, "");
    return rest === "" ? home : home.replace(/[\\/]$/, "") + rest;
}

/**
 * 相对 OS 家目录展开 `~`、`~/x`、`~\x` —— 即宿主 `@deepseek-ai/dsh-home-paths`
 * 中的 `expandHomePath`，此处内联（本插件不依赖该包；scripts/check-compat.mjs
 * 探测 12 会对照真实安装重新核实该形状）。
 */
function expandTildePath(value: string): string {
    if (value === "~") return homedir();
    if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
    return value;
}

/**
 * harness home（DSH_HOME）解析：设置了且非空白的 `$DSH_HOME` 优先（空白覆盖
 * 绝不能解析成当前工作目录），否则 `~/.dsh`；波浪号写法会展开，结果按 home
 * 自身形态的语义解析为绝对路径。沿用宿主 `resolveDshHome()`
 * （`@deepseek-ai/dsh-home-paths`）的语义，此处内联（本插件不依赖该包；
 * scripts/check-compat.mjs 探测 12 会对照真实安装重新核实该形状）。每次调用
 * 都重新解析、绝不持久化：harness home 因机器和用户而异。内置默认白名单
 * （{@link builtinAlwaysDirs}）与会话白名单文件（`session-whitelist.js`）
 * 共用这一个解析，避免两处漂移。
 */
export function resolveDshHome(env: EnvVars = process.env): string {
    const fromEnv = env?.DSH_HOME;
    const selected = typeof fromEnv === "string" && fromEnv.trim() !== "" ? fromEnv : join(homedir(), ".dsh");
    const home = expandTildePath(selected);
    // 按 home 自身形态的语义解析，而不是按宿主的，这样 Windows 形态的 home 在任何
    // 宿主上都保持 `\` 分隔符（反之亦然）。
    const mod = WINDOWS_SHAPE(home) ? win32 : posix;
    return mod.resolve(home);
}

/**
 * shared agent 配置根（`DSH_AGENTS_HOME`）解析：非空白环境变量优先，否则
 * `~/.agents`；波浪号写法展开，结果按自身形态解析为绝对路径。对齐宿主
 * `@deepseek-ai/dsh-home-paths` 的 `resolveAgentsHome()`，每次调用重新解析，
 * 不持久化。该根存放用户共享的 `skills/` 与 `AGENTS.md`，是 DSH 的用户 skill
 * 根之一（另一个是 {@link resolveDshHome} 下的 `skills/`）。
 */
export function resolveAgentsHome(env: EnvVars = process.env): string {
    const fromEnv = env?.DSH_AGENTS_HOME;
    const selected = typeof fromEnv === "string" && fromEnv.trim() !== "" ? fromEnv : join(homedir(), ".agents");
    const home = expandTildePath(selected);
    const mod = WINDOWS_SHAPE(home) ? win32 : posix;
    return mod.resolve(home);
}

/**
 * 内置默认全局白名单（总是放行的根）：
 *
 * - `<DSH_HOME>/dsh-runtimes/dsh-primary-runtime`：Desktop host 安装随附
 *   Python/Node/pnpm 载荷的确切根（`desktop-host` 的 `root`）；
 * - `<DSH_HOME>/skills`：DSH 的用户 skill 根（`user-dsh`）；
 * - `<DSH_AGENTS_HOME>`（默认 `~/.agents`）：共享 agent 配置根，包含
 *   `skills/`（`user-agents`）与 `AGENTS.md`。
 *
 * 每次调用都重新解析、绝不持久化：烘焙的默认值（或持久化的绝对路径）在任何
 * 其他机器上都是错的。返回的条目是普通写法，判定与全局 `always` 条目完全一致
 * —— 没有会话 root，在哪里都生效（见门禁的 `alwaysAllows`）。用户 skill 目录
 * 可能被 agent 编辑，所以按可写放行；其它 skill 来源（项目 / custom / bundled /
 * connector 缓存）只在当前可用时按只读资源豁免，见 {@link builtinReadOnlyAllows}。
 *
 * 内置 office-kit 的输出目录**不**属于这份全局白名单：它是会话私有产物，
 * 由 {@link officeKitSessionOutputDir} 按当前会话血缘根单独匹配。
 */
export function builtinAlwaysDirs(env: EnvVars = process.env): string[] {
    const home = resolveDshHome(env);
    const mod = WINDOWS_SHAPE(home) ? win32 : posix;
    const agentsHome = resolveAgentsHome(env);
    return [
        mod.join(home, "dsh-runtimes", "dsh-primary-runtime"),
        mod.join(home, "skills"),
        agentsHome
    ];
}

/**
 * 内置 `dsh-attachment-local` 的持久附件根：`<DSH_HOME>/attachments/v1`。
 * 模型会在文件句柄里收到该根下的只读保存路径（图片/CUA 截图走 `objects/`，
 * 通用文件走 `files/`），所以它是只读内置资源，而不是可写白名单。
 */
export function builtinAttachmentDir(env: EnvVars = process.env): string {
    const home = resolveDshHome(env);
    const mod = WINDOWS_SHAPE(home) ? win32 : posix;
    return mod.join(home, "attachments", "v1");
}

/** 附件只对按精确路径读取的文件工具放行；不让 glob/grep 枚举全局附件存储。 */
const ATTACHMENT_EXACT_READERS = new Set(["read", "read_image"]);

/**
 * 只读内置资源豁免：仅读取类工具可命中，写入/编辑/shell 一律不命中。
 *
 * - 附件根 `<DSH_HOME>/attachments/v1` 只放行 `read` / `read_image`（精确路径）；
 * - `skillDirs` 是当前可用 skill 的本地 `resourceBase` 目录，放行所有读取类工具
 *   （`read` / `read_image` / `glob` / `grep`），让 skill 能加载 references、列资源。
 *
 * deny 规则与敏感文件检查在门禁更早的位置，不受这里影响。`skillDirs` 由调用方
 * 从实时 skill 注册表解析；查询失败时传空列表即可 fail-closed 回到询问。
 */
export function builtinReadOnlyAllows(toolName: string, target: string, skillDirs: readonly string[] = [], env: EnvVars = process.env): boolean {
    if (toolAccessKind(toolName) !== "read") return false;
    const resolved = expandHomeSpelling(target, env) ?? target;
    if (ATTACHMENT_EXACT_READERS.has(toolName) && lexicallyWithin(resolved, builtinAttachmentDir(env))) return true;
    return skillDirs.some((dir) => typeof dir === "string" && dir !== "" && lexicallyWithin(resolved, dir));
}

/**
 * 内置 office-kit 插件按会话隔离的输出目录。
 *
 * DSH 的 `dsh-office-kit` 把 `document_convert` / `document_recalculate` 的结果
 * 保存在 `<DSH_HOME>/office-kit/outputs/` 下，目录名由
 * `ownerDirectory(owner) = "session-" + sha256(owner) 的前 24 位小写 hex` 生成
 * （宿主 `packages/document/office-kit/src/outputs.ts`）；`owner` 是调用者子代理树
 * 的**根 Session ID**（同主会话的子代理共享一个目录，见 `tool-document` 的
 * `outputOwner()`）。这里只接受调用方传入的血缘根 ID，不解析、不枚举其他会话。
 *
 * 路径的 home 仍走 {@link resolveDshHome}，每次判定重新解析 DSH_HOME；若 DSH 改了
 * 哈希形状或把 `outputDirectory` 配到别处，这里算出的目录匹配不上，门禁回到
 * 询问（fail-closed），不会误放行别的会话。`owner` 缺失时不产生豁免条目。
 */
export function officeKitSessionOutputDir(owner: string | undefined, env: EnvVars = process.env): string | undefined {
    if (owner === undefined || owner === "") return void 0;
    const home = resolveDshHome(env);
    const mod = WINDOWS_SHAPE(home) ? win32 : posix;
    const digest = createHash("sha256").update(owner).digest("hex").slice(0, 24);
    return mod.join(home, "office-kit", "outputs", `session-${digest}`);
}

/** 为一对 target/root 选择路径语义：Windows 形态用 win32，其余用 POSIX。 */
function pathModuleFor(target: string, root?: string): PathModule {
    return WINDOWS_SHAPE(target) || (root !== void 0 && WINDOWS_SHAPE(root)) ? win32 : posix;
}

/**
 * 词法包含：`target` 相对 `root` 解析后不得逃逸出去。
 * Windows 形态的输入在 `path.win32` 下大小写不敏感比较；POSIX 输入无论宿主平台
 * 如何都保持 `path.posix` 语义。
 *
 * 任务 T41：一侧是盘符/UNC 形态、另一侧是 MSYS 盘符写法（`/c/Code`）时，先把
 * MSYS 那侧归一为盘符写法再比较 —— 两者是同一位置的两种拼写，否则白名单里写
 * `C:\Code`、bash 里传 `/c/Code/x` 就永远不命中（每次都弹卡片）。**两侧都不是
 * Windows 形态时不做任何归一**：POSIX 主机上的 `/c/Code` 是根下的 `c` 目录。
 */
export function lexicallyWithin(target: string, root: string, base: string = root): boolean {
    if (target === "") return true;
    // 家目录展开永远解析不到工作区 root 内部。
    if (HOME_PREFIX.test(target)) return false;
    const windowsContext = WINDOWS_SHAPE(target) || WINDOWS_SHAPE(root);
    const subject = windowsContext && !WINDOWS_SHAPE(target) ? toWindowsSpelling(target) : target;
    const rootSpelling = windowsContext && !WINDOWS_SHAPE(root) ? toWindowsSpelling(root) : root;
    const mod = pathModuleFor(subject, rootSpelling);
    const fold = (value: string): string => (mod === win32 ? value.toLowerCase() : value);
    const cwdSpelling = windowsContext && !WINDOWS_SHAPE(base) ? toWindowsSpelling(base) : base;
    const abs = mod.isAbsolute(subject) ? subject : mod.join(cwdSpelling, subject);
    const rel = mod.relative(fold(mod.normalize(rootSpelling)), fold(mod.normalize(abs)));
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${mod.sep}`) && !mod.isAbsolute(rel));
}

/** 把 shell 命令行切成空白分隔的 token，保留带引号（含空格）的片段。 */
export function shellTokens(input: string): string[] {
    const tokens: string[] = [];
    let index = 0;
    while (index < input.length) {
        while (index < input.length && /\s/.test(input[index])) index += 1;
        if (index >= input.length) break;
        const start = index;
        const quote = input[index] === '"' || input[index] === "'" ? input[index] : null;
        if (quote !== null) {
            index += 1;
            while (index < input.length && input[index] !== quote) index += 1;
            index += 1;
        } else {
            while (index < input.length && !/\s/.test(input[index])) index += 1;
        }
        tokens.push(input.slice(start, index));
    }
    return tokens;
}

/** `//server/share` UNC 斜杠写法（share 段必填）。 */
const UNC_SLASH_RUN = /^\/\/[A-Za-z0-9.~_-]+[\\/]/;

/**
 * 当开头的 `/` 其实是正则或注释片段而非路径时返回 true（任务 T15）。Shell 命令
 * 文本里满是 `-Pattern '^\s*(//|/\*|\*)'` 这类模式，把它们的斜杠按绝对路径词法
 * 处理会让每条搜索/计数命令都误触审批。
 *
 * - `/\*`、`/\d` —— 斜杠后的正则转义：绝不是路径。
 * - `//` —— 正则定界符对（`awk //`、`//x`）或注释开始：绝不是路径，除非这串是
 *   UNC 斜杠写法 —— 它总是携带 share 段（`//server/share`；裸 `//server` 没有
 *   share，仍是模式文本）。
 * - `/*` —— 注释开始（`/* TODO */`），除非读起来像 glob：裸 `/*`（token 结束）
 *   保持门禁（`echo /*` 会碰到根目录），`/*glob` 则继续按路径处理。
 */
export function isRegexOrCommentSlash(value: string): boolean {
    if (value === "" || value[0] !== "/") return false;
    const second = value[1];
    if (second === "\\") return true;
    if (second === "/") return !UNC_SLASH_RUN.test(value);
    if (second === "*") {
        // 裸 `/*` 保留其根 glob 含义（`echo /*`）；紧随其后就断掉的
        // （`/* comment */`、`/*|...`）则是注释或正则片段。
        if (value.length < 3) return false;
        return !/[A-Za-z0-9.~_]/.test(value[2]);
    }
    return false;
}


/**
 * 匹配嵌在 token 内部的绝对路径子串（解释器字符串字面量，如
 * `node -e "...'/etc/passwd'..."`、`node -e "...'C:\tmp\file'..."`），此时路径不是
 * token 自己的起始段。路径必须紧跟在引号、反引号、空格、括号、`=`（任务 T7：
 * `FOO=/etc/x`、`--out=C:\x` —— 赋值/选项值形式）或 token 起始之后，这样普通词
 * 里的相对段（如 `src/x`）绝不会被误读为绝对路径。覆盖 POSIX 的 `/`、家目录的
 * `~/` / `~\`、盘符，以及 UNC 的 `\\`。`/` 形式会跳过正则/注释片段（任务 T15，
 * 见 {@link isRegexOrCommentSlash}；内联形式把任何 `/*` 风格的片段一律当片段 ——
 * 嵌入的根 glob 罕见到可以留给它自己的 token 继续走门禁）。接受的误报方向：
 * `cmd -d a=/etc/x`（独立 token 的 `=` 之后的值）也会触发 —— 宁可保守，绝不静默漏掉。
 */
export const INTERIOR_PATH = /(?:^|['"`\s(=])((?:~[\\/]|[A-Za-z]:[\\/]|\\\\|\/(?!(?:\\|\/(?![A-Za-z0-9.~_-]+[\\/])|[*](?![A-Za-z0-9.~_]))))[^'"`;|&<>()]*)/g;

/** 当 shell token 以任意受支持语法拼出绝对路径时返回 true。 */
function isAbsoluteToken(token: string): boolean {
    return token.startsWith("/") || DRIVE_ABSOLUTE.test(token) || UNC_ABSOLUTE.test(token);
}

/** 当 shell token 以任意分隔符写法通过 `..` 逃逸工作区时返回 true。 */
function isEscapeToken(token: string): boolean {
    return token === ".." || token.startsWith("../") || token.startsWith("..\\") || DOTDOT_SEGMENT.test(token);
}

/** 单个路径参数指向工作区外时返回原因，否则 undefined。 */
export function pathReason(value: unknown, root: string, what: string): string | undefined {
    const target = pathEntry(value, root, what);
    return target === void 0 || !target.outside ? void 0 : target.reason;
}

/**
 * 单个参数所引用的一条路径，在工作区内还是外：路径（已做家目录展开）、它的
 * 参数标签，以及逃逸时的原因。任务 T4 对所有条目都判定敏感文件名，因此
 * `outside` 是标记而非过滤器。
 */
function pathEntry(value: unknown, root: string, what: string): PathEntry | undefined {
    if (typeof value !== "string" || value === "") return void 0;
    // 任务 T3：家目录写法展开为真实家目录并在那里判定，因此覆盖家目录的白名单
    // 也覆盖 `~/x`。原因保留原始写法 —— 那是用户认得出来的东西。
    const expanded = expandHomeSpelling(value);
    if (expanded !== void 0) {
        const outside = !lexicallyWithin(expanded, root);
        return {
            path: expanded,
            what,
            outside,
            rule: PATH_RULE.home,
            scanSource: "tool-arg", ...outside ? {reason: `${what} references the user home: \`${value}\``} : {}
        };
    }
    // 无法解析的家目录写法（或 `~user`）：fail-safe，按外部判定。
    if (HOME_PREFIX.test(value)) return {
        path: value,
        what,
        outside: true,
        rule: PATH_RULE.home,
        scanSource: "tool-arg",
        reason: `${what} references the user home: \`${value}\``
    };
    const outside = !lexicallyWithin(value, root);
    // T47：分支词汇按 token 形态给（绝对 > 逃逸 > 相对解析外）。
    const rule = isAbsoluteToken(value) ? PATH_RULE.absolute
        : isEscapeToken(value) ? PATH_RULE.escape
            : PATH_RULE.relative;
    return {
        path: value,
        what,
        outside,
        rule,
        scanSource: "tool-arg", ...outside ? {reason: `${what} is outside the workspace: \`${value}\``} : {}
    };
}

/**
 * 一个 shell token 的候选写法：去引号形式（保留反斜杠，Windows 路径完好）与
 * 反斜杠反转义形式（POSIX `\"` 风格转义）。两者都要判定，因为反转义会把
 * `C:\tmp` 变成 `C:tmp` —— 丢掉 Windows 路径 —— 而保留反斜杠又会漏掉
 * `\/etc\/passwd`。过近似是安全方向。
 */
function tokenCandidates(token: string): string[] {
    const quoteStripped = token.replace(/^["']+|["']+$/g, "");
    const unescaped = quoteStripped.replace(/\\(.)/g, "$1");
    return quoteStripped === unescaped ? [quoteStripped] : [quoteStripped, unescaped];
}

/**
 * 一条 bash/pwsh 命令行引用的全部路径，工作区内与外，按发现顺序（任务 T4 对
 * 全部判定敏感文件名）。`dialect` 选择语法方言（`pwsh` 工具走 pwsh 规则）。
 * 语法层给出的正则字面量/注释/模式位豁免之外，一切回落到保守词法判定。
 */
export function shellEntries(command: unknown, root: string, dialect: ShellDialect = "bash"): PathEntry[] {
    const found: PathEntry[] = [];
    if (typeof command !== "string" || command === "") return found;
    // 任务 T3：不做整条命令的 `$HOME` 拒绝 —— 家目录写法按词展开并按真实
    // 路径判定。单引号整词是字面字符串（`echo '$HOME'` 打印文本，不引用路径）。
    // T47：同时拿到数据源（`ast`/`lexical`），逐条目带进 `scanSource`。
    // T53：PowerShell 的字面量赋值只用于分析副本；不改写审计里的原始 command。
    const analysisCommand = dialect === "pwsh" ? expandPowerShellAssignments(command) : command;
    const {words, origin} = parseShellWordsWithOrigin(analysisCommand, dialect);
    let cwd = root;
    let pendingCd: "set" | "push" | undefined;
    const cwdStack: string[] = [];
    const within = (path: string): boolean => lexicallyWithin(path, root, cwd);
    const resolveCwd = (value: string, base: string): string => {
        const windowsContext = WINDOWS_SHAPE(value) || WINDOWS_SHAPE(base);
        const mod = pathModuleFor(value, base);
        const subject = windowsContext && !WINDOWS_SHAPE(value) ? toWindowsSpelling(value) : value;
        const baseSpelling = windowsContext && !WINDOWS_SHAPE(base) ? toWindowsSpelling(base) : base;
        return mod.normalize(mod.isAbsolute(subject) ? subject : mod.join(baseSpelling, subject));
    };
    for (const word of words) {
        if (word.role === "comment") continue;
        // 任务 T46：Windows 原生命令的斜杠开关（`cmd /c`、`cmd /k`、`findstr /R`）
        // 是命令参数、不是路径 —— 不产生路径条目，因而不进 outside/敏感/学习记账。
        // 判据在语法层（`isWindowsSlashSwitch`），三条切词路径共用同一份命令白名单；
        // 引号内的真实路径仍由下方 INTERIOR 扫描照常拦截。
        if (word.role === "command-switch" || word.role === "text-arg" || word.role === "remote-arg") continue;
        const commandKey = (word.commandName ?? "").toLowerCase();
        if (word.role === "command") {
            if (commandKey === "cd" || commandKey === "set-location" || commandKey === "chdir"
                || commandKey === "push-location" || commandKey === "pushd") {
                pendingCd = commandKey === "push-location" || commandKey === "pushd" ? "push" : "set";
            } else if (commandKey === "pop-location" || commandKey === "popd") {
                cwd = cwdStack.pop() ?? cwd;
                pendingCd = undefined;
            } else {
                pendingCd = undefined;
            }
        }
        let nextCwd: string | undefined;
        if (pendingCd !== undefined && word.role === "arg" && !word.value.startsWith("-")) {
            const expandedCwd = expandHomeSpelling(word.value) ?? word.value;
            nextCwd = resolveCwd(expandedCwd, cwd);
            if (pendingCd === "push") cwdStack.push(cwd);
            pendingCd = undefined;
        }
        // 保守孪生：去引号保留反斜杠的 raw 形态（Windows 路径完好）与语法层
        // 的反转义 value 两者都判定 —— 过近似是安全方向。
        const rawStripped = word.raw.replace(/^["']+|["']+$/g, "");
        const candidates = rawStripped === word.value ? [word.value] : [word.value, rawStripped];
        for (const candidate of candidates) {
            // 剥掉重定向前缀（"2>"、"&>>"、">"、"<"）。
            const t = candidate.replace(/^(?:\d+[<>]|&>>?|[<>]+)/, "");
            if (t === "") continue;
            if (t === "/dev/null" || t.startsWith("/dev/null")) continue;
            // 形态豁免：正则字面量、正则形态文本（含内嵌片段）与正则/注释
            // 斜杠碎片不是文件访问面（硬路径特征已在判定内排除，永不豁免）。
            // 模式参数位上的 `/…/` 定界（`awk '/foo/'`）同理是模式文本。
            const shape = classifyShape(t) ?? (t === word.value ? word.shape : void 0);
            if (shape === "regex-literal" || shape === "comment-slash") continue;
            // 任务 T46：反斜杠转义序列（`\\target\\`、`\d`、孤立 `\`/`\\`）是正则/
            // 模式碎片，不是 UNC 路径 —— 此前被 UNC_ABSOLUTE 抢先判成绝对路径，
            // 生产数据里 `Where-Object { $_.FullName -notmatch '\\target\\' }` 因此
            // 弹卡片（9/55 条命中）。硬路径形态（`\\server\share\x`）在
            // classifyShape 里已归 abs-path，不受本豁免影响。
            if (shape === "regex-escape" && !hasHardPathShape(t)) continue;
            const entrySig = shapeSignature({tool: dialect, command: word.commandName, role: word.role, shape: shape ?? word.shape, quote: word.quote});
            if (isRegexShapedText(t)) continue;
            // T53：语法层确认的 pattern-arg 不再按路径判定；只保留硬路径形态兜底。
            // 空白分隔的复合模式（tree-sitter 偶尔把 `awk '/x/ /etc/y'` 合成了一个
            // pattern-arg 词）里可能夹着真实文件参数；这种保守回落到原判定。
            if (word.role === "pattern-arg" && !hasHardPathShape(t) && !/\s/.test(t)) continue;
            if (word.quote !== "single") {
                const expanded = expandHomeSpelling(t);
                if (expanded !== void 0) {
                    const outside = !within(expanded);
                    found.push({
                        path: expanded,
                        what: "command",
                        shapeSig: entrySig,
                        rule: PATH_RULE.home,
                        scanSource: origin,
                        outside, ...outside ? {reason: `command references the user home: \`${word.raw}\``} : {}
                    });
                    if (outside) return found;
                    continue;
                }
            }
            if (HOME_PREFIX.test(t)) {
                // 无法解析的家目录写法（或 `~user`），或字面 `~` 词：
                // fail-safe，标为外部（决策 D3）。
                found.push({
                    path: t,
                    what: "command",
                    shapeSig: entrySig,
                    rule: PATH_RULE.home,
                    scanSource: origin,
                    outside: true,
                    reason: `command references the user home: \`${word.raw}\``
                });
                return found;
            }
            // 任务 T15 回落：正则/注释斜杠片段（`//`、`/* comment`、`/\*`）
            // 是模式文本、不携带路径。
            if (isRegexOrCommentSlash(t)) continue;
            if (isAbsoluteToken(t)) {
                const outside = !within(t);
                found.push({
                    path: t,
                    what: "command",
                    shapeSig: entrySig,
                    rule: PATH_RULE.absolute,
                    scanSource: origin,
                    outside, ...outside ? {reason: `command references a path outside the workspace: \`${word.raw}\``} : {}
                });
                continue;
            }
            if (isEscapeToken(t)) {
                const outside = !within(t);
                found.push({
                    path: t,
                    what: "command",
                    shapeSig: entrySig,
                    rule: PATH_RULE.escape,
                    scanSource: origin,
                    outside, ...outside ? {reason: `command escapes the workspace: \`${word.raw}\``} : {}
                });
            }
            // 内嵌路径（解释器字符串内容，`node -e "..."` 场景）：模式参数位的
            // 文本不是文件访问面，跳过；其余照扫（含形态豁免）。
            if (word.role === "pattern-arg") continue;
            // T53：语法层已掩掉正则/字符串方法/展示消息字面量的副本；原始 t 仍用于
            // 词级绝对/逃逸判定，这里只影响 INTERIOR_PATH 的内嵌扫描。
            let scanText = t;
            if (t === word.value && word.maskedValue !== undefined) scanText = word.maskedValue;
            else if (t === rawStripped && word.maskedRaw !== undefined) scanText = word.maskedRaw.replace(/^["']+|["']+$/g, "");
            for (const match of scanText.matchAll(INTERIOR_PATH)) {
                // 内嵌扫描的起始分隔符是空白/括号/`=` 时，路径的尾随空白是词法
                // 分隔符，不属于路径本身：`(Join-Path C:\work\project '.tmp')` 的
                // 裸参数会被捕成 `C:\work\project `，导致工作区内路径被判越界（T54）。
                // 引号内则保留尾随空白——POSIX 下它可能是真实文件名的一部分。
                const path = /^['"`]/.test(match[0]) ? match[1] : match[1].trimEnd();
                if (path === "/dev/null" || path.startsWith("/dev/null")) continue;
                const innerShape = classifyShape(path);
                if (innerShape === "regex-literal" || innerShape === "comment-slash") continue;
                // 任务 T46：字符串内容里的反斜杠转义序列（`'\\target\\'`、
                // `'\d'`）同样是模式碎片，不是 UNC 路径。硬路径形态不受影响。
                if (innerShape === "regex-escape" && !hasHardPathShape(path)) continue;
                if (isRegexShapedText(path)) continue;
                // pwsh 比较运算符（`-match`/`-notmatch`/`-like`/`-notlike`）右侧的
                // 字符串内容是模式文本（pattern-arg），不是普通字符串内容。
                const innerRole = /-(?:not)?(?:match|like)\s*['"]?$/.test(t.slice(0, match.index)) ? "pattern-arg" : "string-content";
                const innerSig = shapeSignature({tool: dialect, command: word.commandName, role: innerRole, shape: innerShape, quote: word.quote});
                // 内部的家目录写法同样展开；无法解析的保持 fail-safe。
                const expandedPath = expandHomeSpelling(path);
                if (expandedPath !== void 0) {
                    const outside = !within(expandedPath);
                    found.push({
                        path: expandedPath,
                        what: "command",
                        shapeSig: innerSig,
                        rule: PATH_RULE.home,
                        scanSource: origin,
                        outside, ...outside ? {reason: `command references the user home: \`${path}\``} : {}
                    });
                    continue;
                }
                if (HOME_PREFIX.test(path)) {
                    found.push({
                        path,
                        what: "command",
                        shapeSig: innerSig,
                        rule: PATH_RULE.home,
                        scanSource: origin,
                        outside: true,
                        reason: `command references the user home: \`${path}\``
                    });
                    return found;
                }
                const outside = !within(path);
                found.push({
                    path,
                    what: "command",
                    shapeSig: innerSig,
                    rule: isAbsoluteToken(path) ? PATH_RULE.absolute : isEscapeToken(path) ? PATH_RULE.escape : PATH_RULE.relative,
                    scanSource: origin,
                    outside, ...outside ? {reason: `command references a path outside the workspace: \`${path}\``} : {}
                });
            }
        }
        if (nextCwd !== undefined) cwd = nextCwd;
    }
    return found;
}

/** bash/pwsh 命令行的工作区外引用，按发现顺序。 */
export function shellTargets(command: unknown, root: string, dialect: ShellDialect = "bash"): PathEntry[] {
    return shellEntries(command, root, dialect).filter((entry) => entry.outside);
}

/** bash/pwsh 命令行引用工作区外路径时返回原因，否则 undefined。 */
export function shellReason(command: unknown, root: string, dialect: ShellDialect = "bash"): string | undefined {
    return shellTargets(command, root, dialect)[0]?.reason;
}

/** 当搜索 pattern 以任意受支持写法是绝对路径或逃逸时返回 true。正则/注释斜杠片段（任务 T15）与正则形态文本是模式文本，不是路径。 */
export function isAbsoluteOrEscapingPattern(pattern: string): boolean {
    if (isRegexOrCommentSlash(pattern)) return false;
    const shape = classifyShape(pattern);
    if (shape === "regex-literal" || shape === "comment-slash") return false;
    if (isRegexShapedText(pattern)) return false;
    return pattern.startsWith("/") || HOME_PREFIX.test(pattern) || isAbsoluteToken(pattern) || isEscapeToken(pattern) || DOTDOT_SEGMENT.test(pattern);
}

/**
 * 一次工具调用引用的全部路径，工作区内与外，按发现顺序（任务 T4：敏感文件名
 * 对全部条目判定）。
 */
export function scanTargets(exec: ToolCall, root: string): PathEntry[] {
    const args = (exec.arguments ?? {}) as Record<string, unknown>;
    const pathArg: string | undefined = Object.hasOwn(PATH_TOOLS, exec.name) ? PATH_TOOLS[exec.name] : void 0;
    if (pathArg !== void 0) {
        const target = pathEntry(args[pathArg], root, `\`${exec.name}\` target`);
        return target === void 0 ? [] : [target];
    }
    if (SEARCH_TOOLS.has(exec.name)) {
        const found: PathEntry[] = [];
        if (args.path !== void 0) {
            const target = pathEntry(args.path, root, `\`${exec.name}\` search path`);
            if (target !== void 0) found.push(target);
        }
        // T53：搜索工具的 `pattern` 是正则/文本，不是文件路径；只判定搜索
        // `path`（及精确工具自己的路径参数）。`outside-pattern` 词汇保留兼容，
        // 不再由 pattern 实参产生新命中。
        return found;
    }
    if (SHELL_TOOLS.has(exec.name)) {
        const workdir = args.workdir !== void 0 ? pathEntry(args.workdir, root, `\`${exec.name}\` working directory`) : void 0;
        const commandTargets = shellEntries(args.command, root, exec.name === "pwsh" ? "pwsh" : "bash");
        return workdir === void 0 ? commandTargets : [workdir, ...commandTargets];
    }
    return [];
}

/**
 * 一次工具调用的全部工作区外引用，按发现顺序。
 * 门禁用它来决定 `always` 白名单还覆盖哪些目标。
 */
export function outsideTargets(exec: ToolCall, root: string): PathEntry[] {
    return scanTargets(exec, root).filter((entry) => entry.outside);
}

/** 当上面的精确逐工具扫描器已覆盖该工具时返回 true。 */
export function isPreciselyScanned(name: string): boolean {
    return Object.hasOwn(PATH_TOOLS, name) || SEARCH_TOOLS.has(name) || SHELL_TOOLS.has(name);
}

/** 任务 T8：以路径形态泛化判定的一个参数叶子节点。 */
function genericEntry(value: string, root: string, what: string): PathEntry | undefined {
    const expanded = expandHomeSpelling(value);
    // 任务 T15：正则/注释斜杠片段是模式文本，不是路径。
    const shaped = !isRegexOrCommentSlash(value) && (expanded !== void 0 || isAbsoluteToken(value) || isEscapeToken(value) || HOME_PREFIX.test(value));
    // 只判定路径形态的值；普通文本永远不是目标。
    if (!shaped) return void 0;
    if (expanded !== void 0) {
        const outside = !lexicallyWithin(expanded, root);
        return {
            path: expanded,
            what,
            outside,
            rule: PATH_RULE.home,
            scanSource: "generic", ...outside ? {reason: `${what} references the user home: \`${value}\``} : {}
        };
    }
    const outside = HOME_PREFIX.test(value) ? true : !lexicallyWithin(value, root);
    // T47：泛化扫描同样标注分支词汇（绝对/逃逸/家目录/相对）。
    const rule = HOME_PREFIX.test(value) ? PATH_RULE.home
        : isAbsoluteToken(value) ? PATH_RULE.absolute
            : isEscapeToken(value) ? PATH_RULE.escape
                : PATH_RULE.relative;
    return {path: value, what, outside, rule, scanSource: "generic", ...outside ? {reason: `${what} is outside the workspace: \`${value}\``} : {}};
}

/**
 * 任务 T8（可选启用，`Config.scanAllTools`）：对精确扫描器未覆盖的工具做保守扫描 ——
 * `arguments` 里每个看起来像路径的字符串叶子（绝对路径、`..` 逃逸、家目录写法；
 * 先做展开）都被判定并作为目标返回。普通文本与超过 4096 字符的值会被跳过，
 * 这样叙述性参数绝不会误报。
 */
export function genericTargets(exec: ToolCall, root: string): PathEntry[] {
    const found: PathEntry[] = [];
    const seen = new Set<string>();
    const visit = (value: unknown, key: string): void => {
        if (typeof value === "string") {
            if (value.length === 0 || value.length > 4096 || seen.has(value)) return;
            seen.add(value);
            const entry = genericEntry(value, root, key === "" ? `\`${exec.name}\` argument` : `\`${exec.name}\` ${key}`);
            if (entry !== void 0) found.push(entry);
            return;
        }
        if (Array.isArray(value)) {
            value.forEach((item, index) => visit(item, `${key}[${index}]`));
            return;
        }
        if (value !== null && typeof value === "object") {
            for (const [childKey, child] of Object.entries(value)) visit(child, key === "" ? childKey : `${key}.${childKey}`);
        }
    };
    visit(exec.arguments ?? {}, "");
    return found;
}

/** 工具调用触碰工作区外任何东西时返回原因，否则 undefined。 */
export function outsideReason(exec: ToolCall, root: string): string | undefined {
    return outsideTargets(exec, root)[0]?.reason;
}

/**
 * 白名单条目应对一次违规路径覆盖的目录：类文件目标取其父目录，本身读起来已是
 * 目录的（以 `/` 或 `\` 结尾）取路径本身。
 *
 * 任务 T41：`windowsHost`（默认按宿主平台）为真时，MSYS 盘符写法先归一为盘符
 * 写法 —— 否则 `/c/Code/internal/a.txt` 会被 `posix.dirname` 推成
 * `/c/Code/internal`，而白名单里存的是 `C:\Code`，两者永远匹配不上（弹窗卡片
 * 上显示的目录也正是这个 POSIX 拼写）。POSIX 宿主上不归一。
 */
export function directoryOf(target: string, windowsHost: boolean = process.platform === "win32"): string {
    if (target === "") return target;
    if (HOME_PREFIX.test(target)) return target;
    const value = windowsHost ? toWindowsSpelling(target) : target;
    const mod = WINDOWS_SHAPE(value) ? win32 : posix;
    if (value.endsWith("/") || value.endsWith("\\")) return mod.normalize(value);
    const dir = mod.dirname(mod.normalize(value));
    return dir === "." ? value : dir;
}

/**
 * DSH 自己生成的平台临时目标：平台临时根（`os.tmpdir()` —— Windows 上是 `%TEMP%`）
 * 下 basename 以 `dsh-` / `.dsh-` 开头的一级子目录，含整棵子树。这些是运行时自己的
 * 工作/溢出目录 —— `dsh-subprocess-*`（进程输出溢出文件）、`dsh-spill-*`（工具结果
 * 溢出）、`dsh-*`（沙箱运行器的私有 TEMP，它会把 `TMP`/`TEMP` 重写到这里）、
 * `dsh-shell-*`、`dsh-subprocess-launch-*`、`dsh-office-to-pdf-*`、`dsh-open-in-app-*`、
 * `dsh-native-command-*`、`dsh-workspace-changes-*`、`dsh-hmr-clock-*`、
 * `dsh-acl-skill-*` —— 这样跟随 `spillPath` 或展开 `%TEMP%` 的工具调用永远不需要
 * 弹窗。只有这类子目录内部的绝对写法才匹配：临时根本身、它的普通文件，以及别处
 * 同名目录都保持门禁。
 */
export function isPlatformTempTarget(value: unknown, tempRoot: string = tmpdir()): boolean {
    if (typeof value !== "string" || value === "") return false;
    // 任务 T41：临时根是盘符形态而值是 MSYS 写法时先归一，否则 bash 里引用
    // `/c/Users/…/Temp/dsh-spill-x` 会被当成工作区外的真实路径而弹窗。
    const subject = WINDOWS_SHAPE(tempRoot) ? toWindowsSpelling(value) : value;
    const mod = pathModuleFor(subject, tempRoot);
    if (!mod.isAbsolute(subject)) return false;
    const fold = (v: string): string => (mod === win32 ? v.toLowerCase() : v);
    const rel = mod.relative(fold(mod.normalize(tempRoot)), fold(mod.normalize(subject)));
    if (rel === "" || rel === ".." || rel.startsWith(`..${mod.sep}`) || mod.isAbsolute(rel)) return false;
    const first = rel.split(/[\\/]/)[0] ?? "";
    return first.startsWith("dsh-") || first.startsWith(".dsh-");
}

/** 已编译 glob 缓存（pattern 实际上都是配置常量）。 */
const globCache = new Map<string, RegExp>();

/** 把一个 glob（`*` 任意串，`?` 单字符）编译为锚定的大小写不敏感 RegExp。 */
export function globToRegExp(pattern: string): RegExp {
    let compiled = globCache.get(pattern);
    if (compiled === void 0) {
        const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
        compiled = new RegExp(`^${source}$`, "i");
        globCache.set(pattern, compiled);
    }
    return compiled;
}

/** 任意分隔符写法下的路径 basename（没有则为 ""）。 */
function basenameOf(value: string): string {
    const parts = value.split(/[\\/]/);
    return parts[parts.length - 1] ?? "";
}

/**
 * 任务 T4 的敏感文件维度：把路径的 basename 与 `patterns` 匹配，`allowPatterns`
 * （如 `*.env.example`）和已持久化的 `alwaysPatterns` 先行豁免。返回命中的 pattern
 * 与原因，文件不敏感时返回 `undefined`。判定独立于工作区边界 —— 敏感文件在
 * 工作区内也要询问。
 */
export function sensitiveMatch(value: unknown, config: SensitiveConfig = {}): SensitiveHit | undefined {
    if (typeof value !== "string" || value === "") return void 0;
    const name = basenameOf(value);
    if (name === "") return void 0;
    const matches = (list: readonly string[] | undefined): boolean => (Array.isArray(list) ? list : []).some((pattern) => globToRegExp(pattern).test(name));
    if (matches(config.allowPatterns)) return void 0;
    if (matches(config.alwaysPatterns)) return void 0;
    const hit = (Array.isArray(config.patterns) ? config.patterns : []).find((pattern) => globToRegExp(pattern).test(name));
    return hit === void 0 ? void 0 : {pattern: hit, reason: `sensitive file (matches \`${hit}\`): \`${value}\``};
}

/** 路径指向敏感文件时返回原因，否则 undefined（任务 T4）。 */
export function sensitiveReason(value: unknown, config: SensitiveConfig = {}): string | undefined {
    return sensitiveMatch(value, config)?.reason;
}

/**
 * 两种写法在词法上指向同一位置时返回 true（任务 T9 用它把工作区级白名单条目
 * 的 root 与会话 root 对比）。
 */
export function sameLocation(a: string, b: string): boolean {
    if (a === "" || b === "") return false;
    return lexicallyWithin(a, b) && lexicallyWithin(b, a);
}

/**
 * 任务 T5 的 deny 列表 —— 优先级最高的裁决。以分隔符结尾的条目是目录前缀
 * （包含判定），其余是对完整路径的 glob（`*`/`?`，大小写不敏感）。两侧都先做
 * 家目录展开。返回第一条命中规则，或 `undefined`。
 */
export function denyMatch(value: unknown, denyList: readonly string[] | undefined): string | undefined {
    if (typeof value !== "string" || value === "") return void 0;
    const resolved = expandHomeSpelling(value) ?? value;
    for (const entry of denyList ?? []) {
        if (typeof entry !== "string" || entry === "") continue;
        const rule = expandHomeSpelling(entry) ?? entry;
        if (entry.endsWith("/") || entry.endsWith("\\")) {
            if (lexicallyWithin(resolved, rule)) return entry;
        } else {
            // 任务 T41：glob 分支同样要能跨拼写匹配（deny 里写 `C:\secret\*.pem`、
            // 命令里传 `/c/secret/a.pem` 必须命中）—— 底线规则绝不能因写法不同而
            // 漏放。
            const subject = WINDOWS_SHAPE(rule) && !WINDOWS_SHAPE(resolved) ? toWindowsSpelling(resolved) : resolved;
            if (globToRegExp(rule).test(subject)) return entry;
        }
    }
    return void 0;
}

/** 单路径参数命名目标的文件类工具（值 = 参数名）。 */
export const PATH_TOOLS: Readonly<Record<string, string>> = {read: "file_path", write: "file_path", edit: "file_path", read_image: "file_path"};
/** 可选 `path` 参数（以及绝对 `pattern`）必须留在内部的搜索类工具。 */
export const SEARCH_TOOLS: ReadonlySet<string> = new Set(["glob", "grep"]);
/** 命令文本要扫逃逸路径的 shell 类工具。 */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "pwsh"]);

/**
 * 一次工具调用在会话档位门禁（仅工作区内 / 工作区外只读 / 完全放开）下的访问类型：
 * 纯读取工具在 `outside-read` 放行，任何能改动目标的仍要询问。`read`/`read_image`/
 * `glob`/`grep` 是读；`write`/`edit` 是写；`bash`/`pwsh` 算写，尽管命令可能只是
 * 读 —— shell 命令无法靠词法区分，门禁保持保守。未知工具（如 `scanAllTools`
 * 的保守表面）同理按写处理。
 */
/** 被 {@link toolAccessKind} 判定为只读的工具。 */
const READ_KIND_TOOLS: ReadonlySet<string> = new Set(["read", "read_image", "glob", "grep"]);

export function toolAccessKind(name: string): "read" | "write" {
    return READ_KIND_TOOLS.has(name) ? "read" : "write";
}
