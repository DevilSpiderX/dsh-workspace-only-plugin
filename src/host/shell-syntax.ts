/**
 * Shell 语法分析层：把 bash / pwsh 命令文本切成带**角色标注**的词
 * （浅层结构，不是完整 AST）。这是门禁误判治理的地基：正则字面量
 * （`/^\//`）、注释碎片、模式参数位不再靠词法启发式硬猜，而是由
 * 引号/注释/重定向/命令边界的语法事实直接给出。
 *
 * 数据源（T35）：**web-tree-sitter 真语法树**为主 —— grammar 是
 * `@lumis-sh/wasm-bash` / `@lumis-sh/wasm-powershell` 的预编译 wasm，
 * 随包分发在 `vendor/`（插件安装不跑 install，wasm 必须随仓库走）。
 * 解析器未就绪、加载失败、解析抛错时**回落内置词法切词**（下方
 * `WordScanner`）——失败方向永远保守（fail-closed）：任何无法识别的
 * 结构都退化成普通 `arg` 词，由 `scanner.ts` 的既有词法判定继续按
 * 路径候选处理。本层只提供"确定的豁免"（正则/注释/模式位）与
 * "确定的角色"（重定向目标/赋值值），绝不引入新的放行方向。
 *
 * 纯函数面（classifyShape/isRegexShapedText/shapeSignature）与数据源
 * 解耦，`verify-scanner.ts`/`tests/` 的用例对两条数据源一视同仁。
 */
import {existsSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {Language, Parser} from "web-tree-sitter";
import {
    PWSH_PATTERN_OPERATORS,
    PWSH_STRING_METHODS,
    isPwshMessageOption,
    isPwshTextCommand,
    normalizePwshOperator
} from "./command-semantics.ts";

/** 方言：DSH 的两个 shell 工具。 */
export type ShellDialect = "bash" | "pwsh";

/** 词在命令结构中的角色。 */
export type WordRole =
    /** 命令名（每段第一个词）。 */
    | "command"
    /** 普通参数（默认，最保守）。 */
    | "arg"
    /** 重定向目标（`> x`、`2>> y`）——必然是路径。 */
    | "redirect-target"
    /** 赋值值（`FOO=/etc/x` 的整词形态，T7）。 */
    | "assign-value"
    /** 模式参数位（grep 的 PATTERN、sed 脚本、`-Pattern` 值……）——正则/模式文本。 */
    | "pattern-arg"
    /** 注释（`# ...`、`<# ... #>`）——不携带路径。 */
    | "comment"
    /**
     * Windows 原生命令的斜杠开关（`cmd /c`、`cmd /k`、`findstr /R`、`reg /e:on`）——
     * 开关参数、不是路径（任务 T46）。**只对 `{@link WINDOWS_SLASH_SWITCH_COMMANDS}`
     * 里的命令生效**，形态还须是单段 `/X` / `/x:value`：`cat /etc`、`cd /c/Users`
     * 这类真实 POSIX/ MSYS 写法保持 `arg`，照常走门禁。
     */
    | "command-switch"
    /** 直接展示/消息文本（`Write-Output`、`git commit -m`）——不是路径。 */
    | "text-arg"
    /** 容器/Android 设备内路径（`docker ... sh /w/...`、`adb shell ...`）——不是本机路径。 */
    | "remote-arg";

/** 词自身的形态分类（豁免判据与学习签名的形态段）。 */
export type WordShape =
    /** 正则字面量：`/` 定界 + 锚点/转义/空格特征（`/^\//`、`/^\d+$/`）。 */
    | "regex-literal"
    /** 松正则形态：`/foo/`——与目录写法词法不可分，默认不豁免、可学习开启。 */
    | "regex-literal-loose"
    /** 正则/注释斜杠碎片（T15 的 `//`、`/\*`、`/*` 语义）。 */
    | "comment-slash"
    /** 反斜杠转义序列（`\\target\\`、`\d`、孤立 `\`/`\\`）——正则碎片，不是路径。 */
    | "regex-escape"
    /** 绝对/硬路径写法（盘符、UNC、`//server/share`、`~/`、`..`、POSIX `/` 开头）——永不豁免、不可学。 */
    | "abs-path"
    /** 路径样词（含 `\`/`/` 分隔但非绝对，如 `foo\bar`、`src/main`）。 */
    | "soft-path";

/** 一个词：原始切片、去引号/反转义后的字面值、引号形态、角色与形态。 */
export interface ShellWord {
    /** 命令文本里的原始切片（含引号与重定向前缀）。 */
    readonly raw: string;
    /** 去引号、反转义后的字面内容（判定的主要输入）。 */
    readonly value: string;
    /** 主引号形态：单引号是字面量（不展开 `$HOME`）。 */
    readonly quote: "none" | "single" | "double";
    /** 命令结构角色。 */
    readonly role: WordRole;
    /** 形态分类（正则/注释碎片豁免的判据）。 */
    readonly shape?: WordShape | undefined;
    /** 所属命令段的归一命令名（空串=不可知；`command` 词是它自身）。 */
    readonly commandName?: string | undefined;
    /** 掩掉确定非路径字面量后的 raw（保持长度，供 INTERIOR_PATH 使用）。 */
    readonly maskedRaw?: string | undefined;
    /** 掩掉确定非路径字面量后的 value。 */
    readonly maskedValue?: string | undefined;
}

/**
 * 硬路径特征：无论角色/形态如何都**永不豁免**的安全底线——
 * 盘符、UNC（`\\server\share`，含 share 段）、`//server/share` 斜杠写法、
 * 家目录写法、`..` 逃逸。反斜杠转义序列（`\\target\\`、`\d`）不是硬路径，
 * 归 `regex-escape` 形态（见 {@link isBackslashEscapeSeq}）。
 */
export function hasHardPathShape(value: string): boolean {
    // 多段成对反斜杠（`\\src\\test\\`）是正则转义文本，不是 UNC 路径。
    if (isBackslashEscapeSeq(value)) return false;
    return /^[A-Za-z]:[\\/]/.test(value)
        || /^\\\\[^\\/]+[\\/][^\\/]/.test(value)
        || /^\/\/[A-Za-z0-9.~_-]+[\\/]/.test(value)
        || value.startsWith("~")
        || /\.\.[\\/]/.test(value)
        || value === ".."
        || value.includes(":\\");
}

/**
 * 反斜杠转义序列形态：`\\target\\`、`\d`、`\d+`、`\.`、孤立 `\`/`\\` ——
 * 正则/模式文本的碎片，与路径写法可分（UNC `\\server\share` 有 share 段，
 * 残缺 UNC `\\server` 不在此列、保守归路径）。判别收紧为「明确的转义序列
 * 形态」，其余反斜杠写法一律不归入（fail-closed）。
 */
export function isBackslashEscapeSeq(value: string): boolean {
    if (value === "\\" || value === "\\\\") return true;
    if (/^\\[^\\][+*?]{0,2}$/.test(value)) return true;
    // 单段（`\\target\\`）与多段（`\\src\\test\\`）正则转义；真实 UNC 的
    // 分隔符是单反斜杠，不会被这个成对写法命中。
    if (/^(?:\\\\[A-Za-z0-9_.-]+)+\\\\$/.test(value)) return true;
    return false;
}

/**
 * 正则/模式形态的文本：以 `/` 开头 + 判别特征（锚点、转义、量词、空格、
 * 花括号）——正则字面量与其片段（`/^\//`、`/^\s+,`、`awk '/^\// {print}'`
 * 的程序体）都是模式文本，不是文件访问面。硬路径特征永不归入。
 * 例外：空白分段里出现**裸绝对路径**（`/etc/y`，无判别特征、多段、非
 * `/…/` 定界）说明模式体里嵌着真实路径形态 —— 不豁免，保守上报。
 */
export function isRegexShapedText(value: string): boolean {
    if (!value.startsWith("/") || hasHardPathShape(value)) return false;
    // 明确的 regex 元字符（交替、字符类、量词、分组）优先。
    if (/[|\[\]{}]/.test(value)) return true;
    for (const segment of value.split(/\s+/)) {
        if (!segment.startsWith("/")) continue;
        if (/[\^$\\{}\s]/.test(segment)) continue;
        if (segment.endsWith("/")) continue;
        if (segment.slice(1).includes("/")) return false;
    }
    return /[\^$\\{}\s]/.test(value);
}

/**
 * 形态分类：正则定界形态、T15 的正则/注释碎片、反斜杠转义序列与路径写法。
 * 判定词自身形态，不看命令上下文（那是 `pattern-arg` 的事）。硬路径特征
 * 永不归入豁免形态（归 `abs-path`，同样不可学）。
 */
export function classifyShape(value: string): WordShape | undefined {
    if (value === "") return void 0;
    // 硬路径写法（盘符/UNC/`//server/share`/`~/`/`..`）单列形态、永不豁免。
    if (hasHardPathShape(value)) return "abs-path";
    // T15 语义：`/\*`、`//`（非 UNC）、`/*`（非根 glob）是模式/注释碎片。
    if (value[0] === "/") {
        const second = value[1];
        if (second === "\\") return "comment-slash";
        if (second === "/") return "comment-slash";
        if (second === "*" && value.length >= 3 && !/[A-Za-z0-9.~_]/.test(value[2])) return "comment-slash";
    }
    // 正则字面量：`/` 开头 + `/` 或 `/[a-z]+`（flag）结尾，且含锚点/
    // 转义/空格之一（判别特征）。内容是模式文本，不是文件访问面。
    // loose 只认**以 `/` 结尾**的形态（`/foo/`）——带 flag 的无特征形态
    // 不收（`/etc/x` 的末段会被误当 flag，那是多段路径）。
    if (value.length >= 3 && value[0] === "/") {
        const close = value.lastIndexOf("/");
        if (close > 0) {
            const body = value.slice(1, close);
            const flags = value.slice(close + 1);
            // body 里的 `\/` 是转义斜杠，不是路径分段。
            const unescapedBody = body.replace(/\\\//g, "");
            if (/^[a-z]{0,3}$/i.test(flags) && body !== "" && !unescapedBody.includes("/")) {
                if (/[\^$\\]|\s/.test(body)) return "regex-literal";
                if (flags === "") return "regex-literal-loose";
            }
        }
    }
    // 反斜杠转义序列（`\\target\\`、`\d`、孤立 `\`/`\\`）是正则碎片。
    if (isBackslashEscapeSeq(value)) return "regex-escape";
    // 残缺 UNC（`\\server`）等反斜杠开头的其余写法保守按路径（fail-closed）。
    if (value.startsWith("\\\\")) return "abs-path";
    // POSIX 绝对路径写法（`/etc/x`）是真实路径形态。
    if (value.startsWith("/")) return "abs-path";
    // 路径样词：含分隔符但非绝对（`foo\bar`、`src/main`）。
    if (value.includes("/") || value.includes("\\")) return "soft-path";
    return void 0;
}

/** pwsh 的模式参数名（其后的词是模式文本）。 */
const PWSH_PATTERN_PARAMS: ReadonlySet<string> = new Set([
    "pattern", "match", "notmatch", "include", "exclude", "filter", "scriptblock", "searchstring"
]);

/** 只含字符串字面量的简单表达式（直接文本参数才走 text-arg 豁免）。 */
function isSimpleStringNode(node: TreeNode): boolean {
    if (node.type === "string_literal") return true;
    if (node.type.includes("command") || node.type.includes("script_block") || node.type.includes("variable")
        || node.type.includes("member_access") || node.type.includes("invokation") || node.type.includes("invocation")) return false;
    if (node.namedChildren.length === 0) return false;
    return node.namedChildren.every((child) => isSimpleStringNode(child));
}

interface SourceSpan {
    readonly start: number;
    readonly end: number;
}

/**
 * 收集“确定不是路径”的字符串字面量源码区间（T53）：
 * 模式运算符右侧、字符串方法实参、展示/提交消息文本。嵌套命令不在这里
 * 被吞掉——它们会按自己的参数位单独处理。
 */
function collectNonPathSpans(source: string, node: TreeNode, out: SourceSpan[], inherited: "default" | "text" | "pattern" = "default"): void {
    if (node.type === "string_literal") {
        if (inherited !== "default") out.push({start: node.startIndex, end: node.endIndex});
        return;
    }
    if (node.type === "command") {
        const name = node.childForFieldName("command_name");
        const commandName = name === null ? "" : normalizeCommandName(unquoteValue(source.slice(name.startIndex, name.endIndex), "pwsh"), "pwsh");
        const elements = node.childForFieldName("command_elements");
        if (elements === null) return;
        let lastParam = "";
        for (const child of elements.namedChildren) {
            if (child.type === "command_argument_sep") continue;
            if (child.type === "command_parameter") {
                const match = /^[-/]([A-Za-z][A-Za-z0-9]*)/.exec(source.slice(child.startIndex, child.endIndex));
                lastParam = match === null ? "" : match[1].toLowerCase();
                continue;
            }
            const pattern = PWSH_PATTERN_PARAMS.has(lastParam);
            const message = !pattern && (isPwshTextCommand(commandName) || isPwshMessageOption(commandName, lastParam)) && isSimpleStringNode(child);
            collectNonPathSpans(source, child, out, pattern ? "pattern" : message ? "text" : "default");
            lastParam = "";
        }
        return;
    }
    if (node.type === "comparison_expression") {
        const children = node.children;
        const opIndex = children.findIndex((child) => child.type === "comparison_operator");
        if (opIndex >= 0) {
            const operator = normalizePwshOperator(source.slice(children[opIndex].startIndex, children[opIndex].endIndex));
            if (PWSH_PATTERN_OPERATORS.has(operator)) {
                for (let index = 0; index < opIndex; index += 1) collectNonPathSpans(source, children[index], out, inherited);
                for (let index = opIndex + 1; index < children.length; index += 1) collectNonPathSpans(source, children[index], out, "pattern");
                return;
            }
        }
    }
    if (node.type === "invokation_expression" || node.type === "invocation_expression" || node.type === "member_call_expression") {
        let method = "";
        for (const child of node.children) if (child.type === "member_name") method = source.slice(child.startIndex, child.endIndex).toLowerCase();
        if (PWSH_STRING_METHODS.has(method)) {
            for (const child of node.children) {
                collectNonPathSpans(source, child, out, child.type === "argument_list" ? "text" : inherited);
            }
            return;
        }
    }
    for (const child of node.namedChildren) collectNonPathSpans(source, child, out, inherited);
}

/** 把指定源码区间替换成等长空格，保留引号/结构供后续扫描。 */
function maskSourceSpans(source: string, spans: readonly SourceSpan[]): string {
    if (spans.length === 0) return source;
    const chars = source.split("");
    for (const span of spans) {
        for (let index = Math.max(0, span.start); index < Math.min(chars.length, span.end); index += 1) chars[index] = " ";
    }
    return chars.join("");
}

/** 给一个词附上掩码（只在角色为 arg 时使用；text/pattern/remote 由角色直接跳过）。 */
function withNonPathMask(source: string, node: TreeNode, word: ShellWord): ShellWord {
    if (word.role !== "arg") return word;
    const spans: SourceSpan[] = [];
    collectNonPathSpans(source, node, spans);
    const raw = source.slice(node.startIndex, node.endIndex);
    const local = spans.map((span) => ({start: span.start - node.startIndex, end: span.end - node.startIndex}));
    // 变量展开后的裸相对路径可能让 tree-sitter 走 ERROR 分支；文本兜底仍按
    // PowerShell 运算符/字符串方法的语法形态掩掉字面量，避免 `/` 回退成路径。
    const textual = raw
        .replace(/-(?:replace|split|join|match|notmatch|like|notlike|imatch|inotmatch|ireplace|isplit|csplit|creplace|csplit)\s+(['"])([^'"]*)\1(?:\s*,\s*(['"])([^'"]*)\3)?/gi, (match) => " ".repeat(match.length))
        .replace(/\s-(?:pattern|filter|include|exclude|searchstring)\s+(['"])([^'"]*)\1/gi, (match) => " ".repeat(match.length))
        .replace(/(\.(?:Replace|Split|StartsWith|EndsWith|Contains|IndexOf|LastIndexOf|Substring|Trim|TrimStart|TrimEnd|ToLower|ToUpper|Insert|Remove|PadLeft|PadRight)\s*\()([^)]*)(\))/gi, (_match, prefix: string, args: string, suffix: string) => prefix + " ".repeat(args.length) + suffix);
    if (spans.length === 0 && textual === raw) return word;
    const maskedRaw = maskSourceSpans(textual, local);
    return {...word, maskedRaw, maskedValue: unquoteValue(maskedRaw, "pwsh")};
}

/** 解释器 `-c`/`-e` 代码里的单段 `/Word`（PDF 操作符、正则分隔符）与过度转义测试串。 */
function maskEmbeddedCodeText(text: string): string {
    let masked = text.replace(/(?<![A-Za-z0-9_./-])\/(?:[A-Za-z0-9_.-]+)?(?=\s|['"`(),;\]\[{}:])/g, (match) => " ".repeat(match.length));
    masked = masked.replace(/[A-Za-z]:\\{2,}[^'"\s,;]*/g, (match) => " ".repeat(match.length));
    return masked;
}

function isInterpreterCodeOption(commandName: string, lastParam: string): boolean {
    const base = commandBasename(commandName).toLowerCase();
    const interpreter = base === "node" || base === "node.exe" || base === "py" || base === "py.exe" || base.startsWith("python");
    return interpreter && (lastParam === "c" || lastParam === "e");
}

/** docker/podman 中带值选项（值不是容器内命令；`-v`/`-w` 单独处理）。 */
const DOCKER_VALUE_OPTIONS: ReadonlySet<string> = new Set([
    "-e", "--env", "--env-file", "--name", "--network", "--net", "--user", "-u", "--publish", "-p",
    "--platform", "--label", "-l", "--entrypoint", "--hostname", "-h", "--restart", "--memory", "-m",
    "--cpus", "--cap-add", "--cap-drop", "--device", "--dns", "--add-host", "--log-driver", "--log-opt",
    "--volumes-from", "--tmpfs", "--ulimit", "--pid", "--ipc", "--shm-size", "--security-opt", "--group-add",
    "--link", "--expose", "--health-cmd", "--stop-signal", "--stop-timeout", "--detach-keys", "--pull",
    "--runtime", "--gpus", "--secret", "--config", "--cidfile", "--env-file", "--cgroupns", "--uts", "--userns"
]);
const DOCKER_FLAG_OPTIONS: ReadonlySet<string> = new Set(["--rm", "-d", "--detach", "-i", "--interactive", "-t", "--tty", "--init", "--privileged", "--read-only"]);

/** 给 docker/podman/adb 的参数标 remote-arg；无法确认时原样返回（保守）。 */
function markRemoteRoles(commandName: string, args: ShellWord[]): ShellWord[] {
    const base = commandBasename(commandName).toLowerCase();
    const extra = new Set<number>();
    let from = -1;
    if (base === "adb" || base === "adb.exe") {
        const first = args[0]?.value.toLowerCase() ?? "";
        if (first === "shell" || first === "exec-out") {
            from = 1;
        } else if (first === "pull") {
            // adb pull <device> <host>：第一个位置参数是设备内路径。
            if (args.length > 1) extra.add(1);
        } else if (first === "push") {
            // adb push <host> <device>：第二个位置参数是设备内路径。
            if (args.length > 2) extra.add(2);
        }
    } else if (base === "docker" || base === "docker.exe" || base === "podman" || base === "podman.exe") {
        let index = 0;
        while (index < args.length && args[index].value.startsWith("-")) index += 1;
        const subcommand = args[index]?.value.toLowerCase() ?? "";
        index += 1;
        if (subcommand !== "run" && subcommand !== "create" && subcommand !== "exec") return args;
        while (index < args.length) {
            const value = args[index].value;
            if (!value.startsWith("-")) {
                index += 1;
                break;
            }
            const option = value.split("=")[0];
            if (DOCKER_VALUE_OPTIONS.has(option)) {
                index += value.includes("=") ? 1 : 2;
                continue;
            }
            if (option === "-w" || option === "--workdir") {
                if (!value.includes("=") && index + 1 < args.length) extra.add(index + 1);
                index += value.includes("=") ? 1 : 2;
                continue;
            }
            if (option === "-v" || option === "--volume" || option === "--mount") {
                index += value.includes("=") ? 1 : 2;
                continue;
            }
            if (DOCKER_FLAG_OPTIONS.has(option)) {
                index += 1;
                continue;
            }
            return args;
        }
        from = index;
    }
    if (from < 0 && extra.size === 0) return args;
    return args.map((arg, index) => (from >= 0 && index >= from) || extra.has(index) ? {...arg, role: "remote-arg"} : arg);
}

/** bash 侧"第一个裸词是模式"的命令（grep/sed/awk 族）。 */
const BASH_PATTERN_COMMANDS: ReadonlySet<string> = new Set([
    "grep", "egrep", "fgrep", "rg", "ag", "ack", "sed", "awk", "findstr", "perl", "look", "sngrep"
]);

/** 命令名归一化：`/usr/bin/grep` —— 只取 basename（保守）。 */
function commandBasename(name: string): string {
    const parts = name.split(/[\\/]/);
    return parts[parts.length - 1] ?? name;
}

/**
 * 学习签名的命令段归一：basename + pwsh cmdlet 小写（大小写不敏感方言）。
 * 空串 = 命令名不可知（变量展开/回落），独立成桶、攒不够阈值即不豁免。
 */
export function normalizeCommandName(name: string, dialect: ShellDialect): string {
    const base = commandBasename(name.trim());
    return dialect === "pwsh" ? base.toLowerCase() : base;
}

/**
 * 只展开同一命令内、无歧义的 PowerShell 字面量赋值（T53）。
 *
 * 这是**分析副本**上的近似：不执行脚本、不读环境；变量被重赋值、值里含
 * 空白/引号或引用了未知变量时保持原样。无法展开就维持原有保守扫描。
 */
export function expandPowerShellAssignments(command: string): string {
    if (typeof command !== "string" || !command.includes("=") || !command.includes("$")) return command;
    const values = new Map<string, string>();
    const counts = new Map<string, number>();
    const assignment = /\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(['"])([^'"\r\n]*?)\2/g;
    for (const match of command.matchAll(assignment)) {
        const name = match[1] ?? "";
        const value = match[3] ?? "";
        counts.set(name, (counts.get(name) ?? 0) + 1);
        values.set(name, value);
    }
    for (const [name, count] of counts) if (count > 1) values.delete(name);
    if (values.size === 0) return command;
    const expandValue = (value: string, self: string): string => {
        let current = value;
        for (let round = 0; round < 4; round += 1) {
            const next = current.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (all, braced: string | undefined, plain: string | undefined) => {
                const name = braced ?? plain ?? "";
                if (name === self) return all;
                return values.get(name) ?? all;
            });
            if (next === current) break;
            current = next;
        }
        return current;
    };
    for (const [name, value] of [...values]) {
        const expanded = expandValue(value, name);
        // 带空白/引号的值在未加引号的上下文会改变词法；保守地不展开。
        if (/[\s'"]/.test(expanded)) values.delete(name);
        else values.set(name, expanded);
    }
    if (values.size === 0) return command;
    const expandAt = (text: string, index: number): {text: string; next: number} | undefined => {
        const rest = text.slice(index);
        const match = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(rest);
        if (match === null) return undefined;
        // 赋值左侧的 `$m = ...` 不是变量引用，不能把变量名替换成它的旧值。
        if (/^\s*=/.test(rest.slice(match[0].length))) return undefined;
        const name = match[1] ?? match[2] ?? "";
        const value = values.get(name);
        if (value === undefined) return undefined;
        return {text: value, next: index + match[0].length};
    };
    let out = "";
    let quote: "'" | "\"" | undefined;
    for (let index = 0; index < command.length;) {
        const char = command[index];
        if (quote === "'") {
            out += char;
            if (char === "'") {
                if (command[index + 1] === "'") {
                    out += "'";
                    index += 2;
                    continue;
                }
                quote = undefined;
            }
            index += 1;
            continue;
        }
        if (char === "`" && index + 1 < command.length) {
            out += command.slice(index, index + 2);
            index += 2;
            continue;
        }
        if (char === "'" && quote === undefined) {
            quote = "'";
            out += char;
            index += 1;
            continue;
        }
        if (char === "\"") {
            quote = quote === undefined ? "\"" : undefined;
            out += char;
            index += 1;
            continue;
        }
        if (char === "$") {
            const expanded = expandAt(command, index);
            if (expanded !== undefined) {
                out += expanded.text;
                index = expanded.next;
                continue;
            }
        }
        out += char;
        index += 1;
    }
    return out;
}

/**
 * 以 `/X` 斜杠形式接受开关的 Windows 原生命令（任务 T46）。清单只收
 * **文档化使用斜杠开关**的 `cmd.exe` 内建与 Win32 工具；`cat`/`ls`/`type`/
 * `echo`/`cd` 这类 bash/pwsh 命令（或同名 POSIX 工具）**故意不在表内**，
 * 它们的 `/etc`、`/c/Users` 是真路径，必须继续走门禁。
 */
const WINDOWS_SLASH_SWITCH_COMMANDS: ReadonlySet<string> = new Set([
    "cmd", "cmd.exe", "findstr", "where", "robocopy", "xcopy", "attrib", "icacls", "takeown",
    "reg", "sc", "net", "schtasks", "tasklist", "taskkill", "chkdsk", "diskpart", "format",
    "bcdedit", "wevtutil", "wmic", "forfiles", "openfiles", "setx", "shutdown", "label", "vol",
    "comp", "fc", "choice", "break", "path", "prompt", "title", "tree", "tzutil", "mountvol"
]);

/** 单段斜杠开关形态：`/c`、`/K`、`/R`、`/e:on`、`/v:on`、`/t:1f`。多段（`/c/Users`）不是开关。 */
const WINDOWS_SLASH_SWITCH_SHAPE = /^\/[A-Za-z][A-Za-z0-9]*(?::[^\s/]*)?$/;

/**
 * 该词是不是 Windows 原生命令的开关参数（不是路径）。
 *
 * 三重条件同时成立才判开关，任一不确定就保持保守（返回 false，照常按路径判定）：
 * 1. `commandName` 归一后（basename + 小写）在 {@link WINDOWS_SLASH_SWITCH_COMMANDS} 内；
 * 2. 形态是单段斜杠开关（{@link WINDOWS_SLASH_SWITCH_SHAPE}）；
 * 3. 不是硬路径写法的变体（`/c/Users`、`/cygdrive/c/...` 都有后续 `/`，被条件 2 挡掉）。
 *
 * 为什么需要它：`cmd /c "mvnw.cmd ..."` 的 `/c` 在语法树里是普通 `generic_token`，
 * 形态判定会把它归 `abs-path`，在 Windows 上下文又归一成 `C:\`，于是每次
 * `cmd /c` 都弹审核卡片（生产机实测 3/55 条命中全部是它）。
 */
export function isWindowsSlashSwitch(commandName: string | undefined, value: string): boolean {
    if (commandName === void 0 || commandName === "") return false;
    if (!WINDOWS_SLASH_SWITCH_COMMANDS.has(commandName.toLowerCase())) return false;
    return WINDOWS_SLASH_SWITCH_SHAPE.test(value);
}

/**
 * 形态签名（学习层的归纳键，`learn.ts` 消费）：`工具|命令|角色|形态|引号` ——
 * 判别维度全部保留、绝不泛化到裸 token。命令段是路径词所属命令的归一名
 * （{@link normalizeCommandName}，空串=不可知）。签名级豁免只压掉误报形态的
 * outside 询问，deny/敏感/硬路径照常。
 */
export function shapeSignature(input: {tool: string; command?: string | null | undefined; role: string; shape: string | null | undefined; quote: string}): string {
    return `${input.tool}|${input.command ?? ""}|${input.role}|${input.shape ?? "plain"}|${input.quote}`;
}

// ============================ tree-sitter 数据源 ============================

/** `web-tree-sitter` 语法树节点的最小形状（按用到的面收窄）。 */
interface TreeNode {
    readonly type: string;
    readonly startIndex: number;
    readonly endIndex: number;
    readonly namedChildren: readonly TreeNode[];
    readonly children: readonly TreeNode[];
    childForFieldName(name: string): TreeNode | null;
    fieldNameForChild(index: number): string | null;
}

interface ParserInstance {
    setLanguage(language: unknown): void;
    parse(source: string): {rootNode: TreeNode};
}

interface LoadedParsers {
    bash: ParserInstance;
    pwsh: ParserInstance;
}

let parserPromise: Promise<LoadedParsers | undefined> | undefined;
let parsers: LoadedParsers | undefined;

/**
 * 定位 `vendor/`（wasm 随包分发）：源码直跑（`src/host/`）与产物
 * （`lib/`）两种布局都找，向上最多四级。
 */
function vendoredWasmDir(): string | undefined {
    let dir = fileURLToPath(new URL(".", import.meta.url));
    for (let depth = 0; depth < 4; depth += 1) {
        if (existsSync(join(dir, "vendor", "tree-sitter-bash.wasm"))) return join(dir, "vendor");
        const parent = join(dir, "..");
        if (parent === dir) break;
        dir = parent;
    }
    return void 0;
}

/**
 * 初始化解析器（幂等；失败返回 undefined = 走词法回落）。`index.ts`
 * 在插件装配时预热，扫描热路径同步读 {@link parsers}。
 */
export function initSyntaxParsers(): Promise<LoadedParsers | undefined> {
    if (parserPromise === void 0) {
        parserPromise = (async () => {
            try {
                const vendor = vendoredWasmDir();
                if (vendor === void 0) return void 0;
                await Parser.init({locateFile: () => join(vendor, "web-tree-sitter.wasm")});
                const [bashLang, pwshLang] = await Promise.all([
                    Language.load(join(vendor, "tree-sitter-bash.wasm")),
                    Language.load(join(vendor, "tree-sitter-powershell.wasm"))
                ]);
                const bash = new Parser() as unknown as ParserInstance;
                bash.setLanguage(bashLang);
                const pwsh = new Parser() as unknown as ParserInstance;
                pwsh.setLanguage(pwshLang);
                parsers = {bash, pwsh};
                return parsers;
            } catch {
                // 加载失败 = 永久走词法回落（保守方向）。
                return void 0;
            }
        })();
    }
    return parserPromise;
}

/** 去引号 + 反转义（与词法回落的 value 语义对齐）。 */
function unquoteValue(raw: string, dialect: ShellDialect): string {
    const stripped = raw.replace(/^["']+|["']+$/g, "");
    if (dialect === "pwsh") {
        return stripped.replace(/""/g, "\"").replace(/`(.)/g, "$1");
    }
    return stripped.replace(/\\(.)/g, "$1");
}

/** 引号形态：单引号字面量优先。 */
function quoteOf(raw: string): ShellWord["quote"] {
    if (raw.startsWith("'")) return "single";
    if (raw.startsWith("\"")) return "double";
    return "none";
}

/** 按树节点组装一个词（raw=源切片，value=去引号反转义）。 */
function wordFrom(source: string, node: TreeNode, role: WordRole, dialect: ShellDialect, commandName = ""): ShellWord {
    const raw = source.slice(node.startIndex, node.endIndex);
    const value = unquoteValue(raw, dialect);
    const shape = role === "comment" ? void 0 : classifyShape(value) ?? classifyShape(raw);
    return {raw, value, quote: quoteOf(raw), role, commandName, ...shape !== void 0 ? {shape} : {}};
}

/** bash 的 argument 角色状态（模式位/选项值吞掉）。 */
interface BashArgState {
    commandName: string;
    bareIndex: number;
    pendingOptionValue: boolean;
}

function bashArgumentRole(text: string, state: BashArgState): WordRole {
    // 任务 T46：Windows 原生命令的 `/X` 开关（`cmd /c`）不是路径。
    if (isWindowsSlashSwitch(normalizeCommandName(state.commandName, "bash"), text)) {
        state.pendingOptionValue = false;
        return "command-switch";
    }
    if (text.startsWith("-")) {
        if (/^--?[A-Za-z0-9][-A-Za-z0-9]*$/.test(text)) state.pendingOptionValue = true;
        return "arg";
    }
    if (state.pendingOptionValue) {
        state.pendingOptionValue = false;
        return "arg";
    }
    if (state.bareIndex === 0 && state.commandName !== "" && BASH_PATTERN_COMMANDS.has(commandBasename(state.commandName))) {
        state.bareIndex += 1;
        return "pattern-arg";
    }
    state.bareIndex += 1;
    return "arg";
}

/** 从 bash 语法树提取词（字段驱动：name/argument/destination/整词赋值）。 */
function bashWords(root: TreeNode, source: string): ShellWord[] {
    const out: ShellWord[] = [];
    const state: BashArgState = {commandName: "", bareIndex: 0, pendingOptionValue: false};
    const visit = (node: TreeNode): void => {
        if (node.type === "comment") {
            out.push(wordFrom(source, node, "comment", "bash"));
            return;
        }
        if (node.type === "file_redirect") {
            const destination = node.childForFieldName("destination");
            if (destination !== null) out.push(wordFrom(source, destination, "redirect-target", "bash", normalizeCommandName(state.commandName, "bash")));
            return;
        }
        if (node.type === "variable_assignment") {
            // 整词（`FOO=/etc/x`）与词法回落同形；INTERIOR 仍扫 `=` 值侧。
            out.push(wordFrom(source, node, "assign-value", "bash", normalizeCommandName(state.commandName, "bash")));
            return;
        }
        if (node.type === "command") {
            state.commandName = "";
            state.bareIndex = 0;
            state.pendingOptionValue = false;
            const children = node.children;
            for (let index = 0; index < children.length; index += 1) {
                const child = children[index];
                const field = node.fieldNameForChild(index);
                if (field === "name") {
                    const word = wordFrom(source, child, "command", "bash");
                    state.commandName = word.value;
                    out.push({...word, commandName: normalizeCommandName(word.value, "bash")});
                } else if (field === "argument") {
                    const role = bashArgumentRole(source.slice(child.startIndex, child.endIndex), state);
                    out.push(wordFrom(source, child, role, "bash", normalizeCommandName(state.commandName, "bash")));
                }
            }
            // command 内部的赋值前缀等仍递归（变量赋值在 children 里）。
            for (const child of node.namedChildren) {
                if (child.type === "variable_assignment") visit(child);
            }
            return;
        }
        for (const child of node.namedChildren) visit(child);
    };
    visit(root);
    out.sort((a, b) => a.raw.length - b.raw.length || 0);
    // 按源位置稳定排序（visit 顺序已近似有序，这里按 raw 首次出现位兜底）。
    return out.sort((a, b) => source.indexOf(a.raw) - source.indexOf(b.raw));
}

/** 从 pwsh 语法树提取词（command_name/command_parameter/command_elements）。 */
function pwshWords(root: TreeNode, source: string): ShellWord[] {
    const out: ShellWord[] = [];
    const visit = (node: TreeNode): void => {
        if (node.type === "comment") {
            out.push(wordFrom(source, node, "comment", "pwsh"));
            return;
        }
        if (node.type === "command") {
            const name = node.childForFieldName("command_name");
            const commandName = name === null ? "" : normalizeCommandName(unquoteValue(source.slice(name.startIndex, name.endIndex), "pwsh"), "pwsh");
            if (name !== null) out.push({...wordFrom(source, name, "command", "pwsh"), commandName});
            const elements = node.childForFieldName("command_elements");
            if (elements !== null) {
                const args: ShellWord[] = [];
                let lastParam = "";
                let gitSubcommand = "";
                let gitGrepPatternSeen = false;
                let gitGrepExpectPattern = false;
                let gitAfterDoubleDash = false;
                for (const child of elements.namedChildren) {
                    if (child.type === "command_parameter") {
                        const match = /^[-/]([A-Za-z][A-Za-z0-9]*)/.exec(source.slice(child.startIndex, child.endIndex));
                        lastParam = match === null ? "" : match[1].toLowerCase();
                        const rawParam = source.slice(child.startIndex, child.endIndex).trim();
                        if (commandName === "git") {
                            if (rawParam === "--") gitAfterDoubleDash = true;
                            if (rawParam === "-e" || rawParam === "--regexp") gitGrepExpectPattern = true;
                        }
                        args.push(wordFrom(source, child, "arg", "pwsh", commandName));
                        continue;
                    }
                    if (child.type === "command_argument_sep") continue;
                    // 任务 T46：`cmd /c` 的 `/c` 在语法树里是 generic_token（不是
                    // command_parameter），形态会归 abs-path —— 命令开关另立角色。
                    const word = wordFrom(source, child, "arg", "pwsh", commandName);
                    let gitPattern = false;
                    if (commandName === "git" && !gitAfterDoubleDash) {
                        const gitGlobalValue = ["c", "git-dir", "work-tree", "namespace", "config-env"].includes(lastParam);
                        if (gitSubcommand === "" && !word.value.startsWith("-") && !gitGlobalValue) {
                            gitSubcommand = word.value.toLowerCase();
                        } else if (gitSubcommand === "grep" && !gitGrepPatternSeen) {
                            if (gitGrepExpectPattern) {
                                gitPattern = true;
                                gitGrepExpectPattern = false;
                                gitGrepPatternSeen = true;
                            } else if (!word.value.startsWith("-") && !["a", "b", "c", "m", "f", "o", "threads"].includes(lastParam)) {
                                gitPattern = true;
                                gitGrepPatternSeen = true;
                            }
                        }
                    }
                    const role: WordRole = gitPattern || PWSH_PATTERN_PARAMS.has(lastParam)
                        ? "pattern-arg"
                        : (isPwshTextCommand(commandName) || isPwshMessageOption(commandName, lastParam)) && isSimpleStringNode(child)
                            ? "text-arg"
                        : isWindowsSlashSwitch(commandName, word.value) ? "command-switch" : "arg";
                    const option = lastParam;
                    lastParam = "";
                    let classified: ShellWord = {...word, role};
                    if (role === "arg" && isInterpreterCodeOption(commandName, option)) {
                        classified = {...classified, maskedRaw: maskEmbeddedCodeText(classified.raw), maskedValue: maskEmbeddedCodeText(classified.value)};
                    } else if (role === "arg") {
                        classified = withNonPathMask(source, child, classified);
                    }
                    args.push(classified);
                }
                out.push(...markRemoteRoles(commandName, args));
            }
            return;
        }
        for (const child of node.namedChildren) visit(child);
    };
    visit(root);
    return out.sort((a, b) => source.indexOf(a.raw) - source.indexOf(b.raw));
}

/** tree-sitter 路径：解析失败抛错，由 {@link parseShellWords} 回落词法。 */
function astWords(command: string, dialect: ShellDialect): ShellWord[] {
    const ready = parsers;
    if (ready === void 0) throw new Error("tree-sitter parsers are not ready");
    const tree = (dialect === "pwsh" ? ready.pwsh : ready.bash).parse(command);
    return dialect === "pwsh" ? pwshWords(tree.rootNode, command) : bashWords(tree.rootNode, command);
}

// ============================ 词法回落数据源 ============================

/** bash 的控制操作符（命令边界）。 */
const BASH_CONTROL = ["||", "&&", ";;", "|", ";", "&", "(", ")"];

/**
 * 词法切分的游标状态机（tree-sitter 未就绪/失败时的回落）。引号/转义/
 * 注释/操作符在此一次性处理，角色按"命令边界 → 重定向 → 赋值 →
 * 模式位 → arg"的顺序判定。
 */
class WordScanner {
    private readonly source: string;
    private readonly dialect: ShellDialect;
    private index = 0;
    private expectCommand = true;
    private expectRedirect = false;
    private lastParam = "";
    private bareIndex = 0;
    /** 当前命令段的命令名（模式位判定用）。 */
    private commandName = "";
    /** bash：上一个词是不带值选项时的空值吞掉位（保守：其后一词按 arg）。 */
    private pendingOptionValue = false;

    constructor(source: string, dialect: ShellDialect) {
        this.source = source;
        this.dialect = dialect;
    }

    /** 扫描全部词（注释也作为词输出，由调用方丢弃）。 */
    scan(): ShellWord[] {
        const words: ShellWord[] = [];
        for (let guard = 0; guard < 100_000; guard += 1) {
            this.skipSpace();
            if (this.index >= this.source.length) break;
            const word = this.next();
            if (word === void 0) break;
            words.push(word);
        }
        return words;
    }

    private skipSpace(): void {
        while (this.index < this.source.length && /\s/.test(this.source[this.index])) this.index += 1;
    }

    private next(): ShellWord | undefined {
        const start = this.index;
        const char = this.source[this.index];
        // 注释：词首的 `#`（bash/pwsh 行注释）与 pwsh 块注释。
        if (char === "#") {
            while (this.index < this.source.length && this.source[this.index] !== "\n") this.index += 1;
            return this.finish(this.source.slice(start, this.index), this.source.slice(start, this.index), "none", "comment");
        }
        if (char === "<" && this.dialect === "pwsh" && this.source[this.index + 1] === "#") {
            this.index += 2;
            const close = this.source.indexOf("#>", this.index);
            this.index = close < 0 ? this.source.length : close + 2;
            return this.finish(this.source.slice(start, this.index), this.source.slice(start, this.index), "none", "comment");
        }
        // pwsh here-string：`@'` / `@"` 行尾开始，到行首 `'@` / `"@`。
        if (char === "@" && this.dialect === "pwsh" && (this.source[this.index + 1] === "'" || this.source[this.index + 1] === "\"")) {
            const quote = this.source[this.index + 1];
            this.index += 2;
            if (this.source[this.index] === "\r") this.index += 1;
            if (this.source[this.index] === "\n") this.index += 1;
            const closer = `\n${quote}@`;
            const close = this.source.indexOf(closer, this.index);
            const end = close < 0 ? this.source.length : close + closer.length;
            const raw = this.source.slice(start, end);
            this.index = end;
            return this.finish(raw, raw.slice(raw.indexOf("\n") + 1, close < 0 ? raw.length : close), quote === "'" ? "single" : "double", "arg");
        }
        // 重定向操作符（可带数字前缀、`&` 前缀）：其后的词是路径。
        const redirect = this.matchRedirect();
        if (redirect !== void 0) {
            this.expectRedirect = true;
            this.expectCommand = true;
            return this.finish(redirect, redirect, "none", "arg");
        }
        // 控制操作符：命令边界。
        for (const op of this.dialect === "bash" ? BASH_CONTROL : ["|", ";", "&"]) {
            if (this.source.startsWith(op, this.index)) {
                this.index += op.length;
                this.expectCommand = true;
                this.bareIndex = 0;
                return this.finish(op, op, "none", "arg");
            }
        }
        return this.readWord();
    }

    /** 匹配 `2>`、`&>>`、`>>`、`>`、`<`、`<<` 等重定向形态。 */
    private matchRedirect(): string | undefined {
        const rest = this.source.slice(this.index);
        const match = /^(?:\d+[<>]|&>>?|[<>]{1,2}|<<-?)/.exec(rest);
        if (match === null) return void 0;
        this.index += match[0].length;
        return match[0];
    }

    /** 读一个词：处理引号与转义，产出 raw/value 双面。 */
    private readWord(): ShellWord | undefined {
        const start = this.index;
        let value = "";
        let quote: ShellWord["quote"] = "none";
        while (this.index < this.source.length) {
            const char = this.source[this.index];
            if (/\s/.test(char)) break;
            if (char === "'" && this.dialect === "bash") {
                quote = "single";
                this.index += 1;
                const close = this.source.indexOf("'", this.index);
                const end = close < 0 ? this.source.length : close;
                value += this.source.slice(this.index, end);
                this.index = close < 0 ? this.source.length : close + 1;
                continue;
            }
            if (char === "'" && this.dialect === "pwsh") {
                quote = "single";
                this.index += 1;
                for (; this.index < this.source.length; this.index += 1) {
                    if (this.source[this.index] === "'") {
                        if (this.source[this.index + 1] === "'") {
                            value += "'";
                            this.index += 1;
                            continue;
                        }
                        this.index += 1;
                        break;
                    }
                    value += this.source[this.index];
                }
                continue;
            }
            if (char === "\"") {
                quote = quote === "single" ? quote : "double";
                this.index += 1;
                for (; this.index < this.source.length; this.index += 1) {
                    const inner = this.source[this.index];
                    if (inner === "\"" && this.dialect === "pwsh" && this.source[this.index + 1] === "\"") {
                        value += "\"";
                        this.index += 1;
                        continue;
                    }
                    if (inner === "\"") {
                        this.index += 1;
                        break;
                    }
                    if (inner === "\\" && this.dialect === "bash" && this.index + 1 < this.source.length) {
                        // bash 双引号内仅 `\$`、`` ` ``、`\"`、`\\`、换行是转义；
                        // 其余反斜杠保留（Windows 路径完好）。
                        const escaped = this.source[this.index + 1];
                        if (escaped === "$" || escaped === "`" || escaped === "\"" || escaped === "\\") {
                            value += escaped;
                            this.index += 2;
                            continue;
                        }
                        if (escaped === "\n") {
                            this.index += 2;
                            continue;
                        }
                    }
                    if (inner === "`" && this.dialect === "pwsh" && this.index + 1 < this.source.length) {
                        value += this.source[this.index + 1];
                        this.index += 2;
                        continue;
                    }
                    value += inner;
                }
                continue;
            }
            if (char === "\\" && this.index + 1 < this.source.length) {
                value += this.source[this.index + 1];
                this.index += 2;
                continue;
            }
            if (char === "`" && this.dialect === "pwsh" && this.index + 1 < this.source.length) {
                value += this.source[this.index + 1];
                this.index += 2;
                continue;
            }
            // 操作符字符结束当前词（`$(cmd)`、`a;b` 的边界）。
            if (this.dialect === "bash" && (char === "(" || char === ")")) break;
            if (this.dialect === "bash" && (char === "|" || char === ";" || char === "&")) break;
            if (this.dialect === "pwsh" && (char === "|" || char === ";")) break;
            value += char;
            this.index += 1;
        }
        const raw = this.source.slice(start, this.index);
        return this.finish(raw, value, quote, this.classifyRole(raw, value));
    }

    /** 角色判定：命令边界 → 重定向 → 赋值 → 模式位 → arg。 */
    private classifyRole(raw: string, value: string): WordRole {
        if (this.expectRedirect) {
            this.expectRedirect = false;
            this.expectCommand = true;
            return "redirect-target";
        }
        // T7：赋值形态（`FOO=/etc/x` 的值侧由 INTERIOR 扫，整词仍按保守路径
        // 候选处理）。bash 的赋值前缀不消费命令位（`FOO=x cmd` 命令是 `cmd`）。
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) return "assign-value";
        const isCommand = this.expectCommand;
        this.expectCommand = false;
        if (isCommand) {
            this.bareIndex = 0;
            this.lastParam = "";
            return "command";
        }
        // 任务 T46：Windows 原生命令的 `/X` 开关（`cmd /c`）不是路径，也不是
        // `-Pattern` 那类参数名。两个方言都要判 —— Git Bash 里同样跑 `cmd /c`。
        if (isWindowsSlashSwitch(normalizeCommandName(this.commandName, this.dialect), value)) {
            this.lastParam = "";
            this.pendingOptionValue = false;
            return "command-switch";
        }
        // pwsh：`-Pattern` 等参数名之后的词是模式文本。
        if (this.dialect === "pwsh") {
            const param = /^[-/]([A-Za-z][A-Za-z0-9]*)(?::|$)/.exec(value);
            if (param !== null) {
                this.lastParam = param[1].toLowerCase();
                return "arg";
            }
            if (this.lastParam !== "" && PWSH_PATTERN_PARAMS.has(this.lastParam)) {
                this.lastParam = "";
                return "pattern-arg";
            }
            this.lastParam = "";
        }
        // bash：已知模式命令的第一个裸词（跳过 `-x`、`--opt` 与其值）。
        if (this.dialect === "bash") {
            if (value.startsWith("-")) {
                if (/^--?[A-Za-z0-9][-A-Za-z0-9]*$/.test(value)) {
                    this.pendingOptionValue = true;
                }
                return "arg";
            }
            if (this.pendingOptionValue) {
                this.pendingOptionValue = false;
                return "arg";
            }
            const command = this.commandName;
            if (this.bareIndex === 0 && command !== "" && BASH_PATTERN_COMMANDS.has(commandBasename(command))) {
                this.bareIndex += 1;
                return "pattern-arg";
            }
            this.bareIndex += 1;
        }
        return "arg";
    }

    /** 包装成词并维护命令名游标。 */
    private finish(raw: string, value: string, quote: ShellWord["quote"], role: WordRole): ShellWord {
        if (role === "command") {
            this.commandName = value;
            this.pendingOptionValue = false;
        }
        const shape = role === "comment" ? void 0 : classifyShape(value);
        return {
            raw,
            value,
            quote,
            role,
            commandName: normalizeCommandName(this.commandName, this.dialect),
            ...shape !== void 0 ? {shape} : {}
        };
    }
}

/** 按引号/括号外逗号拆 raw（pwsh 数组构造符）；括号内是表达式，不是数组接缝。 */
function splitRawOnTopLevelCommas(raw: string): string[] {
    const parts: string[] = [];
    let current = "";
    let quote: string | undefined;
    let depth = 0;
    for (let index = 0; index < raw.length; index += 1) {
        const char = raw[index];
        if (quote !== undefined) {
            current += char;
            if (char === "`" && quote === "\"") {
                if (index + 1 < raw.length) {
                    current += raw[index + 1];
                    index += 1;
                }
                continue;
            }
            if (char === quote) {
                if (raw[index + 1] === quote) {
                    current += raw[index + 1];
                    index += 1;
                    continue;
                }
                quote = void 0;
            }
            continue;
        }
        if (char === "'" || char === "\"") {
            quote = char;
            current += char;
            continue;
        }
        if (char === "(" || char === "[" || char === "{") {
            depth += 1;
            current += char;
            continue;
        }
        if (char === ")" || char === "]" || char === "}") {
            depth = Math.max(0, depth - 1);
            current += char;
            continue;
        }
        if (char === "," && depth === 0) {
            parts.push(current);
            current = "";
            continue;
        }
        current += char;
    }
    parts.push(current);
    return parts.filter((part) => part !== "");
}

/**
 * pwsh 逗号数组拆分（一词一路径）：`"a","b"`、`a,b` 的引号外逗号是数组
 * 构造符，切成独立词、各自独立签名（多路径接缝 token 不应存在）；
 * 引号内逗号（`"a,b"`）是字符串内容、不拆；scriptblock（`{...}`）是
 * 语法结构、不拆。bash 的 `","` 是词内字符（方言语义即 `a,b` 一个词），不拆。
 */
function splitPwshCommas(words: ShellWord[]): ShellWord[] {
    const out: ShellWord[] = [];
    for (const word of words) {
        if (word.role === "command" || word.role === "comment" || word.raw.trimStart().startsWith("{")) {
            out.push(word);
            continue;
        }
        const pieces = splitRawOnTopLevelCommas(word.raw);
        if (pieces.length <= 1) {
            out.push(word);
            continue;
        }
        for (const raw of pieces) {
            const value = unquoteValue(raw, "pwsh");
            const shape = classifyShape(value) ?? classifyShape(raw);
            out.push({
                raw,
                value,
                quote: quoteOf(raw),
                role: word.role,
                commandName: word.commandName,
                ...shape !== void 0 ? {shape} : {}
            });
        }
    }
    return out;
}

/**
 * 把一条 bash/pwsh 命令切成带角色标注的词，并报告**数据源**（T47）：
 * `ast` = tree-sitter 真语法树，`lexical` = 内置词法回落。
 *
 * 审批事件要记 `scan_source`：同一条命令在两种数据源下的结论可能不同
 *（T46 的 `cmd /c` 只在语法树路径拿到 `command_name`），没有这一位就分不清
 * "判定错" 与 "解析器没起来、走了保守回落"。**失败方向与
 * {@link parseShellWords} 完全一致**（永不抛错、永不返回不完整信息）。
 */
export function parseShellWordsWithOrigin(command: string, dialect: ShellDialect = "bash"): {words: ShellWord[]; origin: "ast" | "lexical"} {
    if (typeof command !== "string" || command === "") return {words: [], origin: syntaxParserState()};
    let words: ShellWord[];
    let origin: "ast" | "lexical" = "ast";
    try {
        // 未闭合引号/解析器把整条命令吞成零词：都回落词法，绝不静默少扫。
        if (hasUnbalancedQuote(command, dialect)) throw new Error("unbalanced quote");
        words = astWords(command, dialect);
        if (words.length === 0 && command.trim() !== "") throw new Error("empty ast words");
    } catch {
        origin = "lexical";
        words = new WordScanner(command, dialect).scan();
    }
    return {words: dialect === "pwsh" ? splitPwshCommas(words) : words, origin};
}

function hasUnbalancedQuote(command: string, dialect: ShellDialect): boolean {
    let quote: string | undefined;
    for (let index = 0; index < command.length; index += 1) {
        const char = command[index];
        if (quote !== undefined) {
            if (dialect === "pwsh" && char === "`") {
                index += 1;
                continue;
            }
            if (char === quote) {
                if (dialect === "pwsh" && command[index + 1] === quote) {
                    index += 1;
                    continue;
                }
                quote = undefined;
            }
            continue;
        }
        if (char === "'" || char === "\"") {
            quote = char;
            continue;
        }
        if (char === "\\" && dialect === "bash") index += 1;
    }
    return quote !== undefined;
}

/**
 * 语法层当前状态（T47）：`ast` = 解析器已就绪，`lexical` = 尚未预热或永久
 * 回落（`initSyntaxParsers` 失败）。只用于审计标注，不参与判定。
 */
export function syntaxParserState(): "ast" | "lexical" {
    return parsers === void 0 ? "lexical" : "ast";
}

/**
 * 把一条 bash/pwsh 命令切成带角色标注的词。**tree-sitter 语法树优先**，
 * 词法回落兜底；两条数据源都永不抛错、永不返回不完整信息 ——
 * 无法识别的结构按普通词输出（保守方向）。pwsh 的逗号数组在出口
 * 拆成单路径词（一词一路径）。
 */
export function parseShellWords(command: string, dialect: ShellDialect = "bash"): ShellWord[] {
    return parseShellWordsWithOrigin(command, dialect).words;
}
