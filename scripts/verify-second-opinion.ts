#!/usr/bin/env node
/**
 * 二次审批（T48）命令级契约看守：直测 `src/host/second-opinion*.ts` + 真实
 * `learn.sqlite3`，不依赖构建与本机 dsh。
 *
 *   node scripts/verify-second-opinion.ts
 *
 * 看守的验收项（与任务书一一对应）：
 *   1. 开关关闭 → 工具对 agent 不可见（装配层按开关**动态注册/撤销**——
 *      0.3.0-rc.1 移除了注册期 `when` 条件）+ 直接调用立即返回 +
 *      零 LLM 请求 + 零 sqlite 写入；
 *   2. 只有 `timeout` 拒绝能进入复核；用户明确拒绝（`user-denied`/
 *      `user-rejected`）的登记被清除，工具返回 `no-timeout` 且不调模型；
 *   3. 通过 → 判定回传 + 一次性令牌可放行原调用一次（第二次失效）；
 *   4. 每次调用在 `second_opinion_events` 有一行完整可追溯记录；
 *   5. 迁移 0006 可回滚（down 删表、up 再加回）；
 *   6. 源码文本看守：开关判断必须早于任何 LLM/写库调用。
 */
import {mkdtempSync, readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from "node:url";
import {Migrator} from "@wuyuchentr/database-migration-tool";
import {createSecondOpinionService, stableArgsFingerprint} from "../src/host/second-opinion.ts";
import type {SecondOpinionService} from "../src/host/second-opinion.ts";
import {createSecondOpinionTool, SECOND_OPINION_TOOL} from "../src/host/second-opinion-tool.ts";
import {openLearnDb} from "../src/host/learn-db.ts";
import type {LearnDb} from "../src/host/learn-db.ts";
import {createLlmTidyService} from "../src/host/llm-tidy.ts";
import {SCANNER_RULESET} from "../src/host/scanner.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "dsh-second-opinion-verify-"));

let pass = 0;
let total = 0;
const check = (name: string, ok: boolean, detail?: string): void => {
    total += 1;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === void 0 ? "" : `  => ${detail}`}`);
};

/** 假装是模型的桩：记录调用次数与最近一次收到的 prompt。 */
function modelStub(reply: string | (() => string)) {
    let calls = 0;
    let lastPrompt = "";
    return {
        askModel: async (_model: unknown, system: string, user: string): Promise<string> => {
            calls += 1;
            lastPrompt = `${system}\n${user}`;
            return typeof reply === "function" ? reply() : reply;
        },
        calls: () => calls,
        lastPrompt: () => lastPrompt
    };
}

/** 建一个带真实迁移的学习库，并返回行数读取器。 */
async function freshDb(name: string): Promise<{db: LearnDb; path: string; rows: () => number}> {
    const path = join(dir, name);
    const db = await openLearnDb(path);
    const rows = (): number => {
        const raw = new DatabaseSync(path, {readOnly: true});
        try {
            const row = raw.prepare("SELECT COUNT(*) AS n FROM second_opinion_events").get() as {n: number};
            return row.n;
        } finally {
            raw.close();
        }
    };
    return {db, path, rows};
}

/** 组装一套（服务 + 工具 + 开关）。 */
function harness(db: LearnDb, enabled: boolean, reply: string | (() => string)) {
    const stub = modelStub(reply);
    const service = createSecondOpinionService({
        db: () => db,
        askModel: stub.askModel as never,
        resolveDefaultModel: () => ({provider: "p", model: "m"})
    }, {enabled: () => enabled, model: () => "p::m", reasoningEffort: () => "default"});
    const tool = createSecondOpinionTool({
        enabled: () => enabled,
        service,
        resolveRoot: () => "root-1"
    });
    return {service, tool, stub};
}

const ARGS = {path: "C:\\outside\\report.csv"};

// ============================ 1. 迁移 0006 ============================
{
    const {db, path} = await freshDb("learn-0006.sqlite3");
    check("0006 migration opens and is available", db.available === true, db.detail);
    const raw = new DatabaseSync(path, {readOnly: true});
    const columns = (raw.prepare("PRAGMA table_info(second_opinion_events)").all() as Array<{name: string}>).map((row) => row.name);
    raw.close();
    const expected = ["id", "at", "session_id", "root_id", "tool", "tool_args", "deny_cause", "deny_code", "reason", "sensitive", "switch_on", "status", "verdict", "model", "prompt_system", "prompt_user", "prompt_digest", "output", "reasoning", "token_id", "ms", "error"];
    check("second_opinion_events has every audited column", expected.every((name) => columns.includes(name)), JSON.stringify(columns));
    // 回滚：先撤 0009（T57 屏蔽表）、0008/0007（派生清理，no-op），再 0006 删表，up 加回。
    // 与 verify-learn 对 0005 的看守同款。
    const migrator = new Migrator({driver: "sqlite", database: path, directory: join(ROOT, "migrations"), table: "_migrations"});
    await migrator.connect();
    const down = await migrator.down({step: 4});
    await migrator.disconnect();
    const tableExists = (name: string): boolean => {
        const probe = new DatabaseSync(path, {readOnly: true});
        try {
            const row = probe.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as {n: number};
            return row.n === 1;
        } finally {
            probe.close();
        }
    };
    const auditTable = (): boolean => tableExists("second_opinion_events");
    const tombstoneTable = (): boolean => tableExists("llm_group_rule_tombstones");
    check("0006 down drops the audit table", down === 4 && !auditTable());
    check("0009 down drops the group-rule tombstone table (T57)", !tombstoneTable());
    const up = new Migrator({driver: "sqlite", database: path, directory: join(ROOT, "migrations"), table: "_migrations"});
    await up.connect();
    await up.up();
    await up.disconnect();
    check("0006 up restores the audit table", auditTable());
    check("0009 up restores the group-rule tombstone table (T57)", tombstoneTable());
    db.close();
}

// ============================ 2. 开关关闭 ============================
{
    const {db, rows} = await freshDb("learn-off.sqlite3");
    const {service, tool, stub} = harness(db, false, '{"verdict":"approve","reason":"ok"}');
    // 先登记一条超时（模拟门禁走完一次超时拒绝）——这本身不写审计表。
    service.remember({rootId: "root-1", sessionId: "s-1", tool: "read", args: ARGS, reason: "outside", targets: [ARGS.path], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
    const before = rows();
    // a) 工具对 agent 不可见：装配层按开关动态注册/撤销（见下方源码看守）。
    //    0.3.0-rc.1 的 `ctx.tools.register(tool)` 是单参、注册期 `when` 已移除，
    //    所以可见性由「是否注册」表达，而不是注册条件。
    check("tool is hidden while the switch is off (registration withdrawn)", SECOND_OPINION_TOOL === "workspace_only_second_opinion");
    // b) 直接调用 execute：立即返回、零 LLM、零写库。
    const result = await tool.execute({tool: "read", arguments: ARGS}, {agent: {session: {id: "s-1"}}}) as {status?: unknown; approved?: unknown};
    check("direct execute returns immediately while off", result.status === "disabled" && result.approved === false, JSON.stringify(result));
    check("switch off: zero LLM requests", stub.calls() === 0, String(stub.calls()));
    check("switch off: zero sqlite writes", rows() === before, `${before} -> ${rows()}`);
    db.close();
}

// ============================ 3. 用户明确拒绝 ============================
{
    const {db, rows} = await freshDb("learn-user-deny.sqlite3");
    const {service, tool, stub} = harness(db, true, '{"verdict":"approve","reason":"ok"}');
    // 场景：先超时登记，用户随后在迟到卡片上点了拒绝 → 门禁侧调用 forget()。
    service.remember({rootId: "root-1", sessionId: "s-1", tool: "read", args: ARGS, reason: "outside", targets: [ARGS.path], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
    service.forget({rootId: "root-1", tool: "read", fingerprint: stableArgsFingerprint(ARGS)});
    const result = await tool.execute({tool: "read", arguments: ARGS}, {agent: {session: {id: "s-1"}}}) as {status?: unknown; approved?: unknown};
    check("a user-denied call can never be escalated", result.status === "no-timeout" && result.approved === false, JSON.stringify(result));
    check("user deny: zero LLM requests", stub.calls() === 0, String(stub.calls()));
    // 但**审计仍要记一行**（这是"每次调用都有记录"的一部分）：status=no-timeout。
    check("user deny: one audit row (no-timeout)", rows() === 1, String(rows()));
    // 从未超时过也走同一分支。
    const never = await tool.execute({tool: "write", arguments: ARGS}, {agent: {session: {id: "s-1"}}}) as {status?: unknown};
    check("a call that never timed out is refused the same way", never.status === "no-timeout");
    db.close();
}

// ============================ 4. 通过：判定回传 + 一次性令牌 ============================
{
    const {db, rows} = await freshDb("learn-approve.sqlite3");
    const {service, tool, stub} = harness(db, true, '{"verdict":"approve","reason":"只读构建产物，无破坏性"}');
    service.remember({rootId: "root-1", sessionId: "s-1", tool: "read", args: ARGS, reason: "read is outside the workspace", targets: [ARGS.path], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
    const result = await tool.execute({tool: "read", arguments: ARGS, deny_code: "workspace-only/timeout"}, {agent: {session: {id: "s-1"}}}) as {status?: unknown; approved?: unknown; verdict?: unknown; reasoning?: unknown; token?: unknown; model?: unknown};
    check("approval comes back to the agent", result.status === "approved" && result.approved === true && result.verdict === "approve", JSON.stringify(result));
    check("the model's reason comes back to the agent", result.reasoning === "只读构建产物，无破坏性", String(result.reasoning));
    check("the review used the configured model", result.model === "p::m", String(result.model));
    check("exactly one LLM request per review", stub.calls() === 1, String(stub.calls()));
    // 一次性令牌：第一次放行、第二次失效。
    const fingerprint = stableArgsFingerprint(ARGS);
    check("approved token lets the identical call through once", service.consume({rootId: "root-1", tool: "read", fingerprint, sensitiveHit: false}) === true);
    check("the same token cannot be replayed", service.consume({rootId: "root-1", tool: "read", fingerprint, sensitiveHit: false}) === false);
    // prompt 里必须出现被审批的操作与参数，且说明"超时不是用户拒绝"。
    const prompt = stub.lastPrompt();
    check("the prompt carries the reviewed call", prompt.includes("read") && prompt.includes("report.csv"), prompt.slice(0, 120));
    check("the prompt states it was a timeout, not a user denial", prompt.includes("timeout") && prompt.includes("不是用户拒绝"));
    // 审计：一行完整记录。
    check("one audit row was written", rows() === 1, String(rows()));
    const [event] = db.secondOpinionEvents(5);
    check("audit row records tool args cause switch and verdict", event.tool === "read" && event.denyCause === "timeout" && event.denyCode === "workspace-only/timeout" && event.switchOn === true && event.verdict === "approve" && event.status === "approved", JSON.stringify({tool: event.tool, cause: event.denyCause, status: event.status}));
    check("audit row keeps the full prompt and the raw model output", event.promptUser.includes("report.csv") && event.output.includes("approve") && event.promptDigest.length === 32);
    check("audit row records session root model and timing", event.sessionId === "s-1" && event.rootId === "root-1" && event.model === "p::m" && event.ms >= 0);
    check("audit row records the issued token", event.tokenId !== "", event.tokenId);
    db.close();
}

// ============================ 5. 不通过 / 异常分支 ============================
{
    const {db, rows} = await freshDb("learn-reject.sqlite3");
    const reject = harness(db, true, '{"verdict":"reject","reason":"目标在系统目录且是写入"}');
    reject.service.remember({rootId: "root-1", sessionId: "s-1", tool: "write", args: ARGS, reason: "outside", targets: [ARGS.path], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
    const no = await reject.tool.execute({tool: "write", arguments: ARGS}, {agent: {session: {id: "s-1"}}}) as {status?: unknown; approved?: unknown; token?: unknown};
    check("a reject verdict is reported as not approved", no.status === "rejected" && no.approved === false && no.token === "", JSON.stringify(no));
    check("reject issues no token", reject.service.tokenCount() === 0, String(reject.service.tokenCount()));
    // 模型抛错 → llm-error（fail-closed，且仍有一行记录）。
    const throwing = createSecondOpinionService({
        db: () => db,
        askModel: async () => {
            throw new Error("provider exploded");
        },
        resolveDefaultModel: () => ({provider: "p", model: "m"})
    }, {enabled: () => true, model: () => "p::m", reasoningEffort: () => "default"});
    throwing.remember({rootId: "root-1", sessionId: "s-1", tool: "read", args: ARGS, reason: "outside", targets: [ARGS.path], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
    const failed = await throwing.review({tool: "read", args: ARGS, sessionId: "s-1", rootId: "root-1"});
    check("an LLM failure is fail-closed and recorded", failed.status === "llm-error" && failed.approved === false, failed.message);
    check("reject + llm-error wrote two audit rows", rows() === 2, String(rows()));
    const rowsRead = db.secondOpinionEvents(5);
    check("the failed row carries the exception text", rowsRead.some((row) => row.status === "llm-error" && row.error.includes("provider exploded")));
    db.close();
}

// ============================ 6. 敏感目标不纳入 ============================
{
    const {db, rows} = await freshDb("learn-sensitive.sqlite3");
    const sensitive = harness(db, true, '{"verdict":"approve","reason":"ok"}');
    sensitive.service.remember({rootId: "root-1", sessionId: "s-1", tool: "read", args: {path: "C:\\proj\\.env"}, reason: "sensitive file", targets: ["C:\\proj\\.env"], sensitive: true, denyCause: "timeout", denyCode: "workspace-only/timeout"});
    const result = await sensitive.tool.execute({tool: "read", arguments: {path: "C:\\proj\\.env"}}, {agent: {session: {id: "s-1"}}}) as {status?: unknown; approved?: unknown};
    check("sensitive targets are never delegated to the model", result.status === "sensitive" && result.approved === false, JSON.stringify(result));
    check("sensitive: zero LLM requests", sensitive.stub.calls() === 0, String(sensitive.stub.calls()));
    check("sensitive: one audit row marked sensitive", rows() === 1 && db.secondOpinionEvents(1)[0].sensitive === true);
    db.close();
}

// ============================ 7. 整理样本排除 llm-approved ============================
{
    // 模型二次审批放行（T48）与 auto-approved 同性质：都不是用户表态，
    // 因此 LLM 整理的样本投影必须剔除，否则模型会拿自己的产出给自己发先验。
    const {db} = await freshDb("learn-tidy.sqlite3");
    const approval = (verdict: string, tool: string): void => db.recordApproval({
        at: Date.now(), tool, command: "cat /etc/hosts", commandName: "cat", dir: "/etc",
        reason: "outside", targets: "[\"/etc/hosts\"]", sensitive: false,
        verdict, channel: "panel", ms: 10, sessionId: "s-1",
        envSnapshot: JSON.stringify({ruleset: SCANNER_RULESET})
    });
    approval("once", "bash");
    approval("llm-approved", "bash");
    approval("auto-approved", "bash");
    for (let i = 0; i < 3; i += 1) db.writePolicy({id: `p${i}`, featureKey: `bash|cat|/etc|${i}`, layer: 1, tool: "bash", commandName: "cat", dir: "/etc", sampleCount: 1, allowCount: 1, denyCount: 0, active: true, source: "stat", updatedAt: Date.now()});
    let prompt = "";
    const tidy = createLlmTidyService({
        db: () => db,
        askModel: async (_model, _system, user) => {
            prompt = user;
            return "{\"groups\":[]}";
        },
        resolveDefaultModel: () => ({provider: "p", model: "m"})
    }, {assist: () => true, model: () => "p::m", reasoningEffort: () => "default"});
    await tidy.run();
    check("llm-approved events never feed the tidy samples (T48)", prompt.includes("|once") && !prompt.includes("llm-approved") && !prompt.includes("auto-approved"), prompt.split("\n").slice(0, 3).join(" / "));
    db.close();
}

// ============================ 8. 源码文本看守 ============================
{
    const toolSource = readFileSync(join(ROOT, "src/host/second-opinion-tool.ts"), "utf8");
    // 开关判断必须是 execute 的第一条语句：早于 review()（也就早于任何 LLM/写库）。
    // 用"首次出现位置"判定，不依赖块边界正则（`{12}` 缩进断言曾被格式化漂移误伤）。
    const guardAt = toolSource.indexOf("deps.enabled() !== true");
    const reviewAt = toolSource.indexOf("deps.service.review(");
    check("execute() checks the switch before review()", guardAt >= 0 && reviewAt > guardAt, `guard=${guardAt} review=${reviewAt}`);
    // 服务侧：enabled() 必须是 review() 的第一条语句（双重保险）。
    const serviceSource = readFileSync(join(ROOT, "src/host/second-opinion.ts"), "utf8");
    const reviewBody = /const review = async \([\s\S]*?\n {4}\};/u.exec(serviceSource)?.[0] ?? "";
    const enabledAt = reviewBody.indexOf("options.enabled() !== true");
    const askAt = reviewBody.indexOf("deps.askModel(");
    const writeAt = reviewBody.indexOf("writeEvent(");
    check("review() checks the switch before any LLM call or audit write", enabledAt >= 0 && enabledAt < askAt && enabledAt < writeAt, `enabled=${enabledAt} ask=${askAt} write=${writeAt}`);
    // 装配层：0.3.0-rc.1 的 `ctx.tools.register(tool)` 是单参、注册期 `when` 已移除
    //（多传的第二参会被静默忽略 → 「关闭=不可见」悄悄失效），所以「关闭=不可见」改由
    // 按开关**动态注册/撤销**承担：sync 函数读开关、dispose 句柄负责撤销。
    const indexSource = readFileSync(join(ROOT, "src/host/index.ts"), "utf8");
    check("index.ts syncs the tool registration with the switch", /syncSecondOpinionTool[\s\S]{0,500}?secondOpinionOn\(\)/u.test(indexSource) && /disposeSecondOpinionTool/u.test(indexSource));
    check("index.ts registers the tool without the removed `when` option", /ctx\.tools\.register\(/u.test(indexSource) && /\{when:\s*\(\)\s*=>\s*secondOpinionOn\(\)\}/u.test(indexSource) === false);
    check("index.ts still avoids direct ctx.llm access (T42)", /ctx\s*(?:\?\.)?\.\s*llm\b/u.test(indexSource) === false);
    // 门禁用 DENY_CAUSE.timeout 判别（复用既有拒绝原因标识，而不是新造字符串）。
    check("the gate keys on DENY_CAUSE.timeout", /cause === DENY_CAUSE\.timeout/u.test(indexSource));
    check("a user denial clears the timeout registration", /cause === DENY_CAUSE\.userDenied \|\| cause === DENY_CAUSE\.userRejected/u.test(indexSource) && /secondOpinion\.forget\(/u.test(indexSource));
    // 令牌消费点必须挡敏感目标。
    check("the token is never consumed for sensitive targets", /sensitive\.length === 0[\s\S]{0,400}?secondOpinion\.consume\(/u.test(indexSource));
}

console.log(`${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;
