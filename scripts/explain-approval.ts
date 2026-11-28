/**
 * 审批事件回放器（T47）：从 `learn.sqlite3` 直接读一行 `approval_events`，
 * 用**当前**扫描器重算同一份输入，回答"这条到底为什么弹窗、现在还会不会弹"。
 *
 * 为什么是独立脚本而不是 Remote 方法：误判分析发生在**拿不到插件会话**的时候
 *（生产机上的库被拷回来、或要批量扫历史），只读脚本不需要宿主、不需要 UI。
 * 库以 `readOnly` 打开、**不跑迁移**——分析工具绝不能改被分析的库。
 *
 * 用法：
 *   node scripts/explain-approval.ts --db <learn.sqlite3> --id <uuid>
 *   node scripts/explain-approval.ts --db <learn.sqlite3> --last [--match <text>]
 *   ... [--format text|json]
 *
 * 退出码：0 = 正常（无论是否误判）；1 = 参数错或用库不可读。
 */
import {DatabaseSync} from "node:sqlite";
import {initSyntaxParsers} from "../src/host/shell-syntax.ts";
import {explainApprovalRow} from "../src/host/approval-audit.ts";
import type {ApprovalExplanation} from "../src/host/approval-audit.ts";

interface Row {
    readonly id: string;
    readonly at: number;
    readonly tool: string;
    readonly command: string;
    readonly command_name: string;
    readonly dir: string;
    readonly reason: string;
    readonly targets: string;
    readonly sensitive: number;
    readonly verdict: string;
    readonly channel: string;
    readonly ms: number;
    readonly session_id: string;
    readonly token: string | null;
    readonly shape_sig: string | null;
    readonly hit_reason: string | null;
    readonly hit_rule: string | null;
    readonly scan_source: string | null;
    readonly gate_layers: string | null;
    readonly tool_args: string | null;
    readonly root: string | null;
    readonly dialect: string | null;
    readonly env_snapshot: string | null;
    readonly deny_cause: string | null;
    readonly code: string | null;
}

/** 只读打开库并取出一行（`--id` 精确、`--last` 最近一条，可带 `--match` 过滤）。 */
function loadRow(path: string, options: {id: string; last: boolean; match: string}): Row | undefined {
    const db = new DatabaseSync(path, {readOnly: true});
    try {
        if (options.id !== "") {
            return db.prepare("SELECT * FROM approval_events WHERE id = ?").get(options.id) as Row | undefined;
        }
        // `--last`：最近一条；`--match` 在 tool/command/dir/reason/token 上做包含匹配
        //（与 `searchApprovals` 的 LIKE 面同口径，但包含诊断列 token）。
        if (options.match === "") {
            return db.prepare("SELECT * FROM approval_events ORDER BY at DESC LIMIT 1").get() as Row | undefined;
        }
        const needle = `%${options.match}%`;
        return db.prepare(
            "SELECT * FROM approval_events WHERE tool LIKE ? OR command LIKE ? OR dir LIKE ? OR reason LIKE ? OR token LIKE ? ORDER BY at DESC LIMIT 1"
        ).get(needle, needle, needle, needle, needle) as Row | undefined;
    } finally {
        db.close();
    }
}

/** 从 `env_snapshot` 里取规则集版本（老行没有该列/该键 → 空串）。 */
function rulesetOf(row: Row): string {
    try {
        const parsed = JSON.parse(row.env_snapshot ?? "") as {ruleset?: unknown};
        return typeof parsed.ruleset === "string" ? parsed.ruleset : "";
    } catch {
        return "";
    }
}

/** 文本渲染：先给人看的结论，再给机器可核对的对照表。 */
function renderText(row: Row, explanation: ApprovalExplanation): string {
    const lines: string[] = [];
    lines.push(`event ${row.id} (${new Date(row.at).toISOString()})`);
    lines.push(`  verdict=${row.verdict} channel=${row.channel ?? ""} ms=${row.ms} sensitive=${row.sensitive === 1 ? "yes" : "no"}`);
    lines.push(`  tool=${row.tool} dialect=${row.dialect ?? ""} commandName=${row.command_name ?? ""}`);
    lines.push(`  root=${row.root ?? "<none>"}`);
    lines.push(`  command=${row.command ?? ""}`);
    lines.push(`  reason=${row.reason ?? ""}`);
    if (row.code !== null && row.code !== void 0 && row.code !== "") lines.push(`  code=${row.code}`);
    lines.push("  recorded:");
    lines.push(`    token=${row.token ?? "<none>"} shapeSig=${row.shape_sig ?? "<none>"}`);
    lines.push(`    hitReason=${row.hit_reason ?? "<none>"} hitRule=${row.hit_rule ?? "<none>"} scanSource=${row.scan_source ?? "<none>"}`);
    lines.push(`    ruleset=${rulesetOf(row) || "<none>"} gateLayers=${row.gate_layers ?? "<none>"}`);
    lines.push("  recomputed (current scanners):");
    if (!explanation.replayable) {
        lines.push("    <not replayable>");
    } else if (explanation.recomputed.length === 0) {
        lines.push("    <no path entries>");
    } else {
        for (const entry of explanation.recomputed) {
            lines.push(`    ${entry.outside ? "OUT" : "in "} ${entry.path} [${entry.rule || "?"} via ${entry.scanSource || "?"}] ${entry.shapeSig}`);
        }
    }
    lines.push(`  expected=${explanation.expected} misjudged=${explanation.misjudged === null ? "unknown" : String(explanation.misjudged)}`);
    lines.push(`  note: ${explanation.note}`);
    return lines.join("\n");
}

async function main(): Promise<number> {
    const argv = process.argv.slice(2);
    const arg = (name: string): string => {
        const index = argv.indexOf(name);
        return index >= 0 && index + 1 < argv.length ? argv[index + 1] : "";
    };
    const dbPath = arg("--db");
    const id = arg("--id");
    const match = arg("--match");
    const format = arg("--format") || "text";
    const last = argv.includes("--last");
    if (dbPath === "") {
        console.error("usage: node scripts/explain-approval.ts --db <learn.sqlite3> (--id <uuid> | --last [--match <text>]) [--format text|json]");
        return 1;
    }
    if (id === "" && !last) {
        console.error("either --id <uuid> or --last is required");
        return 1;
    }
    // 先预热语法解析器：否则扫描器走词法回落，回放结论会与线上不同（T47 的
    // `scan_source` 就是为了让人看出这一点）。
    await initSyntaxParsers();
    let row: Row | undefined;
    try {
        row = loadRow(dbPath, {id, last, match});
    } catch (error) {
        console.error(`cannot read ${dbPath}: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
    }
    if (row === void 0) {
        console.error("no matching approval event");
        return 1;
    }
    const explanation = explainApprovalRow({
        tool: row.tool,
        command: row.command ?? "",
        root: row.root ?? "",
        dialect: row.dialect ?? "",
        toolArgs: row.tool_args ?? "",
        token: row.token ?? "",
        shapeSig: row.shape_sig ?? "",
        hitReason: row.hit_reason ?? "",
        hitRule: row.hit_rule ?? "",
        scanSource: row.scan_source ?? "",
        ruleset: rulesetOf(row),
        verdict: row.verdict
    });
    if (format === "json") {
        console.log(JSON.stringify({row, explanation}, void 0, 2));
    } else {
        console.log(renderText(row, explanation));
    }
    return 0;
}

process.exitCode = await main();
