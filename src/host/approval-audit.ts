/**
 * 审批事件的**判定诊断**（T47）：把"为什么弹这张卡"变成一行自证的数据。
 *
 * 背景：T46 修 `cmd /c` 误判时，生产记录里只有 `token=/c` 与一句中文 reason，
 * 判定基准（会话 cwd）、命中分支（绝对路径？逃逸？家目录？）、解析数据源
 *（tree-sitter 还是词法回落）、当时的插件版本与扫描器规则集**全都没有** ——
 * 于是只能靠"猜 + 在生产机上重跑"复现。本模块补齐三件事：
 *
 * 1. `sanitizeArgsForAudit`：把工具参数净化成可长期保存的 JSON（内容类键
 *    只留长度，单串截断），**绝不把文件正文写进审计库**。
 * 2. `buildGateLayers` / `buildEnvSnapshot`：记录判定时的前置层快照与环境版本，
 *    没有它们，同一份输入在两版逻辑下会得出不同结论而无法分辨。
 * 3. `explainApprovalRow`：**离线回放**——用当前扫描器重算同一份输入，与记录里
 *    的分支/形态对照，给出 `expected`（现在会放行还是仍要问）与 `misjudged`。
 *
 * 依赖方向：只 import `scanner.ts`/`shell-syntax.ts`/`version.ts`，
 * **不 import `learn-db.ts`**（那边要 import 本模块的构造器，反向依赖会成环）。
 */
import {PATH_RULE, SCANNER_RULESET, isPreciselyScanned, scanTargets, shellEntries} from "./scanner.ts";
import {syntaxParserState} from "./shell-syntax.ts";
import type {ShellDialect} from "./shell-syntax.ts";
import {PLUGIN_VERSION} from "./version.ts";

/** 审计参数里"内容体积大、与判定无关"的键：只记长度，不记内容。 */
const CONTENT_KEYS = new Set(["content", "newstring", "oldstring", "text", "body", "data", "payload", "contents", "newtext", "oldtext"]);

/** 单串在审计里的上限（与 `approval_events.tool_args` 的 4096 总预算匹配）。 */
const STRING_LIMIT = 512;

/** 参数净化的递归深度与数组长度上限（防病态输入）。 */
const DEPTH_LIMIT = 4;
const ARRAY_LIMIT = 64;

/** 净化后的参数 JSON 总长上限（列宽 4096，留出余量）。 */
const ARGS_LIMIT = 4000;

/**
 * 把工具参数净化成可长期保存的 JSON 字符串。
 *
 * 规则：内容类键（`content`/`newString`/`oldString`…）替换为 `<omitted: N chars>`；
 * 其余字符串超 512 字符截断并注明原长；深度/数组超限折叠为标记；总长超预算
 * 只保留键名清单。**任何异常返回 `"{}"`**——审计是附带产物，绝不因它影响门禁。
 */
export function sanitizeArgsForAudit(args: unknown): string {
    try {
        const limited = limitValue(args, "", 0);
        const json = JSON.stringify(limited);
        if (json.length <= ARGS_LIMIT) return json;
        return JSON.stringify({_truncated: true, keys: Object.keys((args ?? {}) as Record<string, unknown>).slice(0, 32)});
    } catch {
        return "{}";
    }
}

function limitValue(value: unknown, key: string, depth: number): unknown {
    if (depth > DEPTH_LIMIT) return "<deep>";
    if (typeof value === "string") {
        if (CONTENT_KEYS.has(key.toLowerCase())) return `<omitted: ${value.length} chars>`;
        return value.length > STRING_LIMIT ? `${value.slice(0, STRING_LIMIT)}…<+${value.length - STRING_LIMIT} chars>` : value;
    }
    if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
    if (Array.isArray(value)) {
        const items = value.slice(0, ARRAY_LIMIT).map((item) => limitValue(item, key, depth + 1));
        if (value.length > ARRAY_LIMIT) items.push(`<+${value.length - ARRAY_LIMIT} items>`);
        return items;
    }
    if (typeof value === "object" && value !== null) {
        const out: Record<string, unknown> = {};
        for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) out[childKey] = limitValue(child, childKey, depth + 1);
        return out;
    }
    return `<${typeof value}>`;
}

/** 门禁前置层快照的输入（全部由 `index.ts` 的 pre-execute 现成变量提供）。 */
export interface GateLayerInput {
    /** 会话档位：`off` / `outside-read` / `outside-write`。 */
    readonly scope: string;
    /** 插件主开关（`enabled`）。 */
    readonly enabled: boolean;
    /** 是否走了泛化扫描（T8）。 */
    readonly genericScan: boolean;
    /** `realpathCheck` 是否开启（T11）。 */
    readonly realpathCheck: boolean;
    /** 该目标命中了工作区外白名单（`alwaysAllows`）。 */
    readonly whitelisted: boolean;
    /** 档位本身已放行工作区外访问（`outsideReadsPass`）。 */
    readonly outsideReadsPass: boolean;
    /** 无感学习 L1 形态豁免命中。 */
    readonly learnedExempt: boolean;
    /** L2 审批意图自动通过判定为真（`shouldAutoApprove`）。 */
    readonly autoApprove: boolean;
    /** 该目标命中敏感文件名规则。 */
    readonly sensitive: boolean;
    /** `autoApproveSensitive` 是否开启（决定敏感目标能否自动通过）。 */
    readonly autoApproveSensitive: boolean;
}

/**
 * 把前置层结论压成一行 JSON（进 `gate_layers`）。
 *
 * 只记**布尔结论**与档位，不记规则内容：需要看规则时读 `Config`，而这里要回答的
 * 是"当时是哪一层把它推到了弹窗/放行"。字段名即层名，对照 AGENTS.md
 *「作用点顺序：deny 规则 → 敏感 → 白名单 → L2 自动通过 → L1 形态豁免 → 弹窗」。
 */
export function buildGateLayers(input: GateLayerInput): string {
    try {
        return JSON.stringify({
            scope: input.scope,
            enabled: input.enabled,
            genericScan: input.genericScan,
            realpathCheck: input.realpathCheck,
            outsideReadsPass: input.outsideReadsPass,
            whitelisted: input.whitelisted,
            autoApprove: input.autoApprove,
            autoApproveSensitive: input.autoApproveSensitive,
            learnedExempt: input.learnedExempt,
            sensitive: input.sensitive
        });
    } catch {
        return "";
    }
}

/** 环境快照的输入：需要额外记录的 `Config` 开关（由调用方给出，避免本模块读配置）。 */
export interface EnvSnapshotInput {
    /** 当前 `Config` 里与判定相关的开关快照（如 `scanAllTools`/`learnFromDecisions`）。 */
    readonly config?: Readonly<Record<string, unknown>> | undefined;
    /** 扫描器规则集版本（缺省取 `SCANNER_RULESET`）。 */
    readonly ruleset?: string | undefined;
}

/**
 * 环境与版本快照（进 `env_snapshot`）。
 *
 * 为什么必须记：**同一条命令在不同版本/不同解析器状态下结论不同**。T46 之后
 * `cmd /c` 放行，T46 之前判越界；tree-sitter wasm 起不来时走词法回落，拿不到
 * `command_name` 也就认不出开关。回放时若发现 `ruleset` 与当前不同，只能说
 * "当时按旧规则判"，不能断言"当时判错了"。
 */
export function buildEnvSnapshot(input: EnvSnapshotInput = {}): string {
    try {
        return JSON.stringify({
            plugin: PLUGIN_VERSION,
            ruleset: input.ruleset ?? SCANNER_RULESET,
            node: process.versions.node ?? "",
            platform: process.platform,
            arch: process.arch,
            syntax: syntaxParserState(),
            config: input.config ?? {}
        });
    } catch {
        return "";
    }
}

/** 回放输入：一条审批事件里与判定相关的部分（取自 `ApprovalEvent`）。 */
export interface ApprovalReplayInput {
    readonly tool: string;
    /** 原始命令行（shell 工具）或空串。 */
    readonly command: string;
    /** 会话工作区根——词法包含判定的基准。 */
    readonly root: string;
    /** `bash` / `pwsh` / 空串。 */
    readonly dialect?: string | undefined;
    /** 净化后的参数 JSON（非 shell 工具回放用）。 */
    readonly toolArgs?: string | undefined;
    /** 记录里的命中值。 */
    readonly token?: string | undefined;
    readonly shapeSig?: string | undefined;
    readonly hitReason?: string | undefined;
    readonly hitRule?: string | undefined;
    readonly scanSource?: string | undefined;
    /** 记录时的扫描器规则集（从 `env_snapshot` 里取出）。 */
    readonly ruleset?: string | undefined;
    readonly verdict?: string | undefined;
}

/** 重算出的一个命中条目（只保留诊断需要的字段）。 */
export interface RecomputedEntry {
    readonly path: string;
    readonly outside: boolean;
    readonly rule: string;
    readonly scanSource: string;
    readonly shapeSig: string;
    readonly sensitiveRule?: string | undefined;
}

/** 回放结论。 */
export interface ApprovalExplanation {
    /** 输入是否足够重算（缺 root/command/args 的历史行为 false）。 */
    readonly replayable: boolean;
    readonly input: {
        readonly tool: string;
        readonly command: string;
        readonly root: string;
        readonly dialect: string;
    };
    /** 记录侧的原值（原样回显，便于对照）。 */
    readonly recorded: {
        readonly token: string;
        readonly shapeSig: string;
        readonly hitReason: string;
        readonly hitRule: string;
        readonly scanSource: string;
        readonly ruleset: string;
        readonly verdict: string;
    };
    /** 用当前逻辑重算出的命中条目。 */
    readonly recomputed: readonly RecomputedEntry[];
    /** 当前逻辑下这条调用会怎样：`allow` 不弹、`ask` 仍要问、`unknown` 无法判定。 */
    readonly expected: "allow" | "ask" | "unknown";
    /** `true` = 记录判了风险但当前逻辑认为不该判（修订后修复的误判）；`null` = 无法判定。 */
    readonly misjudged: boolean | null;
    /** 人类可读结论（一行）。 */
    readonly note: string;
}

/**
 * 离线回放一条审批事件：用**当前**扫描器重算同一份输入，与记录里的分支对照。
 *
 * 判定口径：重算后该 `token` 还产生 `outside` 条目 → 仍需询问；不再产生 →
 * 记录若判过风险即为误判。`ruleset` 与当前不同时**不下 `misjudged` 结论**
 *（旧规则下的判定不能拿新规则判对错），只标注 `note`，避免伪造结论。
 */
export function explainApprovalRow(row: ApprovalReplayInput): ApprovalExplanation {
    const root = typeof row.root === "string" ? row.root : "";
    const command = typeof row.command === "string" ? row.command : "";
    const dialect: ShellDialect | undefined = row.dialect === "pwsh" ? "pwsh" : row.dialect === "bash" ? "bash" : void 0;
    const recorded = {
        token: row.token ?? "",
        shapeSig: row.shapeSig ?? "",
        hitReason: row.hitReason ?? "",
        hitRule: row.hitRule ?? "",
        scanSource: row.scanSource ?? "",
        ruleset: row.ruleset ?? "",
        verdict: row.verdict ?? ""
    };
    const input = {tool: row.tool, command, root, dialect: row.dialect ?? ""};
    // 缺基准就无法词法重算：老行（0005 之前）只有 token/dir，不能假装能回放。
    if (root === "") {
        return {
            replayable: false,
            input,
            recorded,
            recomputed: [],
            expected: "unknown",
            misjudged: null,
            note: "row has no `root` (recorded before T47) — workspace containment cannot be recomputed; re-record instead of replaying"
        };
    }
    const entries = replayEntries(row, root, dialect);
    const recomputed: RecomputedEntry[] = entries.map((entry) => ({
        path: entry.path,
        outside: entry.outside,
        rule: entry.rule ?? "",
        scanSource: entry.scanSource ?? "",
        shapeSig: entry.shapeSig ?? ""
    }));
    // 记录里的 token 是否仍然命中（"这个词现在还会不会出事"）。
    const token = recorded.token;
    const tokenHit = token === "" ? void 0 : entries.find((entry) => entry.path === token);
    const anyOutside = entries.some((entry) => entry.outside);
    const expected: "allow" | "ask" = anyOutside ? "ask" : "allow";
    const rulesetMismatch = recorded.ruleset !== "" && recorded.ruleset !== SCANNER_RULESET;
    const recordedRisk = recorded.hitReason !== "" || (recorded.verdict !== "" && recorded.verdict !== "allow");
    const misjudged = !recordedRisk ? null : rulesetMismatch ? null : expected === "allow" ? true : false;
    const noteParts: string[] = [];
    if (rulesetMismatch) noteParts.push(`recorded under ruleset "${recorded.ruleset}", current is "${SCANNER_RULESET}" — do not read the delta as a misjudgement`);
    if (tokenHit === void 0 && token !== "") {
        const why = recorded.hitRule === PATH_RULE.absolute && /^\/[A-Za-z][A-Za-z0-9]*(?::[^\s/]*)?$/u.test(token) ? " (looks like a command switch: T46 command-switch)" : "";
        noteParts.push(`no entry for "${token}" anymore${why}`);
    } else if (tokenHit !== void 0) {
        noteParts.push(`"${token}" still yields ${tokenHit.rule ?? "a rule"} (outside=${String(tokenHit.outside)})`);
    }
    if (anyOutside && tokenHit === void 0) noteParts.push("other targets still keep the call outside: see `recomputed`");
    if (noteParts.length === 0) noteParts.push(expected === "ask" ? "still asks" : "would now be allowed");
    return {replayable: true, input, recorded, recomputed, expected, misjudged, note: noteParts.join("; ")};
}

/** 用当前扫描器重算命中条目（shell 工具走命令行，其余走净化后的参数）。 */
function replayEntries(row: ApprovalReplayInput, root: string, dialect: ShellDialect | undefined): ReturnType<typeof shellEntries> {
    const shellish = dialect !== void 0 || row.tool === "pwsh" || row.tool === "bash";
    if (shellish && row.command !== "") return shellEntries(row.command, root, dialect ?? (row.tool === "pwsh" ? "pwsh" : "bash"));
    if (isPreciselyScanned(row.tool)) {
        try {
            const args = typeof row.toolArgs === "string" && row.toolArgs !== "" ? JSON.parse(row.toolArgs) as Record<string, unknown> : {};
            return scanTargets({name: row.tool, arguments: args}, root);
        } catch {
            return [];
        }
    }
    return [];
}
