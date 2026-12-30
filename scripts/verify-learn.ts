/**
 * 无感学习层验证：判决分类、形态签名、归纳/回撤闭环、fail-safe 降级。
 * 直测 `src/host/learn.ts` + `learn-db.ts`（临时 sqlite 库），不依赖
 * 构建与本机 dsh：
 *
 *   node scripts/verify-learn.ts
 */
import {mkdtempSync, readFileSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from "node:url";
import {Migrator} from "@wuyuchentr/database-migration-tool";
import {createLearnService, decidesExemption, shapeSignature, verdictClass} from "../src/host/learn.ts";
import type {LearnHitInput} from "../src/host/learn.ts";
import {createLlmTidyService, restoreSuppressedGroup} from "../src/host/llm-tidy.ts";
import {UUIDV7_PATTERN} from "../src/host/uuid.ts";
import {SCANNER_RULESET} from "../src/host/scanner.ts";

let pass = 0;
let total = 0;
const check = (name: string, ok: boolean, detail?: string): void => {
    total += 1;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === void 0 ? "" : `  => ${detail}`}`);
};

// --- 判决分类：只有 user-denied/user-rejected 是学习负样本 ---
check("verdict once => allow", verdictClass("once") === "allow");
check("verdict always => allow", verdictClass("always") === "allow");
check("verdict user-denied => user-deny", verdictClass("user-denied") === "user-deny");
check("verdict user-rejected => user-deny", verdictClass("user-rejected") === "user-deny");
check("verdict timeout => other-deny（不计负样本）", verdictClass("timeout") === "other-deny");
check("verdict no-channel => other-deny（不计负样本）", verdictClass("no-channel") === "other-deny");
check("verdict cancelled => other-deny（不计负样本）", verdictClass("cancelled") === "other-deny");

// --- 形态签名（五段：工具|命令|角色|形态|引号）：判别维度全保留 ---
check("signature keeps dimensions", shapeSignature({tool: "bash", command: "awk", role: "pattern-arg", shape: "regex-literal", quote: "single"}) === "bash|awk|pattern-arg|regex-literal|single");
check("signature null shape => plain", shapeSignature({tool: "pwsh", command: "get-childitem", role: "arg", shape: null, quote: "none"}) === "pwsh|get-childitem|arg|plain|none");
check("signature unknown command => empty segment", shapeSignature({tool: "pwsh", role: "arg", shape: "regex-escape", quote: "single"}) === "pwsh||arg|regex-escape|single");

// --- 归纳判定 ---
check("exempt at threshold with zero deny", decidesExemption({allowCount: 3, denyCount: 0}, 3));
check("not exempt below threshold", !decidesExemption({allowCount: 2, denyCount: 0}, 3));
check("not exempt with any user deny", !decidesExemption({allowCount: 9, denyCount: 1}, 3));
check("threshold floor is 2", decidesExemption({allowCount: 2, denyCount: 0}, 1));

const dir = mkdtempSync(join(tmpdir(), "dsh-learn-verify-"));
const hit = (over: Partial<LearnHitInput> = {}): LearnHitInput => ({
    tool: "bash",
    command: "awk '/^\\// {print}'",
    token: "/^\\//",
    shapeSig: "bash|awk|pattern-arg|regex-literal|single",
    commandName: "awk",
    role: "pattern-arg",
    shape: "regex-literal",
    hitReason: "outside",
    isFocus: true,
    sessionId: "sess-learn",
    ...over
});

// --- 闭环：放行到阈值自动豁免；用户拒绝立即回撤；超时只观察不回撤 ---
{
    const service = createLearnService(join(dir, "learn.sqlite3"), {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await service.ready;
    service.record([hit()], "once");
    service.record([hit()], "once");
    check("below threshold still asks", !service.isExempt("bash|awk|pattern-arg|regex-literal|single"));
    service.record([hit()], "once");
    check("threshold reached => exempt", service.isExempt("bash|awk|pattern-arg|regex-literal|single"));
    service.record([hit()], "timeout");
    check("timeout keeps exemption（观察不回撤）", service.isExempt("bash|awk|pattern-arg|regex-literal|single"));
    service.record([hit()], "user-denied");
    check("user deny revokes exemption", !service.isExempt("bash|awk|pattern-arg|regex-literal|single"));
    service.record([hit()], "once");
    service.record([hit()], "once");
    service.record([hit()], "once");
    service.record([hit()], "once");
    check("deny history blocks re-exemption", !service.isExempt("bash|awk|pattern-arg|regex-literal|single"));
    const features = service.features();
    const feature = features.find((item) => item.shape === "bash|awk|pattern-arg|regex-literal|single");
    check("feature counters", feature !== void 0 && feature.allowCount === 7 && feature.denyCount === 1 && feature.timeoutCount === 1, JSON.stringify(feature));
    check("search finds events", service.search("awk").length > 0);
    check("search by signature", service.search("pattern-arg").length > 0);
    const rows = service.search("awk", 5);
    check("hit id is uuidv7 and session preserved", rows.every((row) => UUIDV7_PATTERN.test(row.id)) && rows.every((row) => row.sessionId === "sess-learn"), JSON.stringify(rows.map((row) => [row.id, row.sessionId])));
    check("hit command name preserved", rows.every((row) => row.commandName === "awk"), JSON.stringify(rows.map((row) => row.commandName)));
    check("removeFeature revokes", service.removeFeature("bash|awk|pattern-arg|regex-literal|single") && !service.isExempt("bash|awk|pattern-arg|regex-literal|single"));
    service.close();
}

// --- 开关关闭：不记账 ---
{
    const service = createLearnService(join(dir, "learn-off.sqlite3"), {enabled: () => false, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await service.ready;
    service.record([hit()], "once");
    service.record([hit()], "once");
    service.record([hit()], "once");
    check("disabled => no learning", service.features().length === 0 && !service.isExempt("bash|awk|pattern-arg|regex-literal|single"));
    service.close();
}

// --- 审批事件（T36）：弹窗即记、不论结果，模糊搜索可查 ---
{
    const service = createLearnService(join(dir, "learn-approval.sqlite3"), {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await service.ready;
    const base = {
        at: Date.now(),
        tool: "bash",
        command: "cat /etc/x",
        commandName: "cat",
        dir: "/etc",
        reason: "command references a path outside the workspace",
        targets: "[\"/etc/x\"]",
        sensitive: false,
        channel: "panel",
        ms: 1234,
        sessionId: "sess-1"
    };
    service.db.recordApproval({...base, verdict: "once"});
    service.db.recordApproval({...base, verdict: "user-denied", ms: 50});
    service.db.recordApproval({...base, verdict: "timeout", channel: "none", ms: 120000});
    const all = service.db.searchApprovals("cat", 10);
    check("approval events recorded regardless of outcome", all.length === 3, JSON.stringify(all.map((item) => item.verdict)));
    check("approval search by verdict", service.db.searchApprovals("user-denied", 10).length === 1);
    check("approval search by dir", service.db.searchApprovals("/etc", 10).length === 3);
    check("approval fields preserved", all.some((item) => item.verdict === "timeout" && item.ms === 120000 && item.channel === "none"));
    check("approval id is uuidv7", all.every((item) => UUIDV7_PATTERN.test(item.id)), JSON.stringify(all.map((item) => item.id)));
    // --- T47：一行自证 —— 诊断列落库、读回、空串统一为 NULL、旧行兼容 ---
    service.db.recordApproval({
        ...base,
        verdict: "once",
        token: "/c",
        shapeSig: "pwsh|cmd|arg|abs-path|none",
        hitReason: "outside",
        hitRule: "outside-absolute",
        scanSource: "ast",
        gateLayers: "{\"scope\":\"ask\"}",
        toolArgs: "{\"command\":\"cmd /c \\\"mvnw.cmd -o test\\\"\"}",
        root: "C:\\\\Code\\\\internal\\\\business-platform-server-wt1",
        dialect: "pwsh",
        envSnapshot: "{\"ruleset\":\"t47\"}",
        denyCause: "timeout",
        code: "workspace-only/timeout"
    });
    const diagnosed = service.db.searchApprovals("cat", 20).filter((item) => item.token === "/c");
    check("approval diagnostics recorded (T47)", diagnosed.length === 1, JSON.stringify(diagnosed));
    const diag = diagnosed[0];
    check("approval diagnostics readable (T47)",
        diag !== void 0 && diag.shapeSig === "pwsh|cmd|arg|abs-path|none" && diag.hitRule === "outside-absolute" && diag.scanSource === "ast"
        && (diag.root ?? "").endsWith("business-platform-server-wt1") && diag.dialect === "pwsh" && diag.code === "workspace-only/timeout"
        && diag.envSnapshot === "{\"ruleset\":\"t47\"}" && diag.gateLayers === "{\"scope\":\"ask\"}" && (diag.toolArgs ?? "").includes("mvnw.cmd"));
    check("approval diagnostics absent on legacy rows read as empty (T47)", all.every((item) => item.token === "" && item.root === "" && item.hitRule === "" && item.code === ""), JSON.stringify(all.map((item) => [item.token, item.root])));
    service.close();
}

// --- Flyway 式迁移（T38）：首次建库、幂等重开、迁移历史 ---
{
    const dbPath = join(dir, "learn-migrate.sqlite3");
    const first = createLearnService(dbPath, {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await first.ready;
    check("migrations applied on first open", first.db.available === true);
    first.db.recordHit({...hit(), at: Date.now(), verdict: "once"});
    first.close();
    const second = createLearnService(dbPath, {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await second.ready;
    check("reopen is idempotent and keeps data", second.db.available && second.db.search("awk", 5).length === 1, JSON.stringify(second.db.search("awk", 5).map((row) => row.token)));
    second.close();
    const migrator = new Migrator({driver: "sqlite", database: dbPath, directory: fileURLToPath(new URL("../migrations", import.meta.url)), table: "_migrations"});
    await migrator.connect();
    const status = await migrator.status();
    await migrator.disconnect();
    check("migration history recorded in _migrations", status.length === 9 && status[0].executed === true && status[0].name === "0001_init" && status[1].executed === true && status[1].name === "0002_add_command_name" && status[2].executed === true && status[2].name === "0003_learn_policies" && status[3].executed === true && status[3].name === "0004_tidy_command_name" && status[4].executed === true && status[4].name === "0005_approval_diagnostics" && status[5].executed === true && status[5].name === "0006_second_opinion" && status[6].executed === true && status[6].name === "0007_reset_derived_learning" && status[7].executed === true && status[7].name === "0008_reset_derived_learning" && status[8].executed === true && status[8].name === "0009_group_rule_tombstones", JSON.stringify(status));
}

// --- T53：0007 清空旧规则集派生学习，但审计事件保留 ---
{
    const dbPath = join(dir, "learn-reset-derived.sqlite3");
    const service = createLearnService(dbPath, {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await service.ready;
    service.db.writeFeature({shape: "pwsh|where-object|pattern-arg|regex-escape|none", allowCount: 3, denyCount: 0, timeoutCount: 0, exempt: true, updatedAt: Date.now()});
    service.db.writePolicy({id: "p1", featureKey: "pwsh|where-object|/", layer: 1, tool: "pwsh", commandName: "where-object", dir: "/", sampleCount: 5, allowCount: 5, denyCount: 0, active: true, source: "stat", updatedAt: Date.now()});
    service.db.writeGroupRule({id: "g1", matcher: {tool: "pwsh", command: "where-object", dir: "/"}, sampleCount: 5, allowCount: 5, denyCount: 0, active: true, updatedAt: Date.now()});
    service.db.recordApproval({at: Date.now(), tool: "pwsh", command: "Where-Object { $_ -notmatch '/' }", commandName: "where-object", dir: "/", reason: "outside", targets: "[]", sensitive: false, verdict: "once", channel: "panel", ms: 1, sessionId: "s1"});
    service.close();
    const migrator = new Migrator({driver: "sqlite", database: dbPath, directory: fileURLToPath(new URL("../migrations", import.meta.url)), table: "_migrations"});
    await migrator.connect();
    // 0009 是最新一条：回滚 3 步才能把 0007 也撤下，再 up 重放 0007（T57 起）。
    await migrator.down({step: 3});
    await migrator.up();
    await migrator.disconnect();
    const reopened = createLearnService(dbPath, {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await reopened.ready;
    check("0007 clears derived learning (T53)", reopened.db.features().length === 0 && reopened.db.policies().length === 0 && reopened.db.groupRules().length === 0, JSON.stringify({f: reopened.db.features().length, p: reopened.db.policies().length, g: reopened.db.groupRules().length}));
    check("0007 keeps approval audit (T53)", reopened.db.searchApprovals("Where-Object", 10).length === 1);
    reopened.close();
}

// --- T54：0008 再次清空旧规则集（t48）派生学习，但审计事件保留 ---
{
    const dbPath = join(dir, "learn-reset-derived-t49.sqlite3");
    const service = createLearnService(dbPath, {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await service.ready;
    service.db.writeFeature({shape: "pwsh|test-path|string-content|abs-path|none", allowCount: 3, denyCount: 0, timeoutCount: 0, exempt: true, updatedAt: Date.now()});
    service.db.writePolicy({id: "p2", featureKey: "pwsh|join-path|/", layer: 1, tool: "pwsh", commandName: "join-path", dir: "/", sampleCount: 5, allowCount: 5, denyCount: 0, active: true, source: "stat", updatedAt: Date.now()});
    service.db.writeGroupRule({id: "g2", matcher: {tool: "pwsh", command: "join-path", dir: "/"}, sampleCount: 5, allowCount: 5, denyCount: 0, active: true, updatedAt: Date.now()});
    service.db.recordApproval({at: Date.now(), tool: "pwsh", command: "Test-Path -LiteralPath (Join-Path C:\\work\\项目\\思明大队服务器 '.tmp')", commandName: "test-path", dir: "C:\\work\\项目\\思明大队服务器 ", reason: "outside", targets: "[]", sensitive: false, verdict: "once", channel: "panel", ms: 1, sessionId: "s1"});
    service.close();
    const migrator = new Migrator({driver: "sqlite", database: dbPath, directory: fileURLToPath(new URL("../migrations", import.meta.url)), table: "_migrations"});
    await migrator.connect();
    // 0009 是最新一条：回滚 2 步才能把 0008 也撤下，再 up 重放 0008（T57 起）。
    await migrator.down({step: 2});
    await migrator.up();
    await migrator.disconnect();
    const reopened = createLearnService(dbPath, {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await reopened.ready;
    check("0008 clears derived learning (T54)", reopened.db.features().length === 0 && reopened.db.policies().length === 0 && reopened.db.groupRules().length === 0, JSON.stringify({f: reopened.db.features().length, p: reopened.db.policies().length, g: reopened.db.groupRules().length}));
    check("0008 keeps approval audit (T54)", reopened.db.searchApprovals("Join-Path", 10).length === 1);
    reopened.close();
}

// --- T47：0005 迁移**可回滚**（down 真的把 12 列删掉，up 又能加回来） ---
{
    const dbPath = join(dir, "learn-rollback.sqlite3");
    const service = createLearnService(dbPath, {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await service.ready;
    service.close();
    const columns = (): string[] => {
        const db = new DatabaseSync(dbPath, {readOnly: true});
        try {
            return (db.prepare("PRAGMA table_info(approval_events)").all() as Array<{name: string}>).map((row) => row.name);
        } finally {
            db.close();
        }
    };
    const DIAG = ["token", "shape_sig", "hit_reason", "hit_rule", "scan_source", "gate_layers", "tool_args", "root", "dialect", "env_snapshot", "deny_cause", "code"];
    const after = columns();
    check("0005 adds all 12 diagnostic columns (T47)", DIAG.every((name) => after.includes(name)), JSON.stringify(after));
    const migrator = new Migrator({driver: "sqlite", database: dbPath, directory: fileURLToPath(new URL("../migrations", import.meta.url)), table: "_migrations"});
    await migrator.connect();
    // 先回滚 0009（T57 屏蔽表）、0008/0007（no-op）与 T48 的 0006（二次审批审计表），再回滚 0005 的诊断列。
    const rolledT48 = await migrator.down({step: 4});
    await migrator.disconnect();
    const tableCount = (): number => {
        const db = new DatabaseSync(dbPath, {readOnly: true});
        try {
            const row = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'second_opinion_events'").get() as {n: number};
            return row.n;
        } finally {
            db.close();
        }
    };
    check("0009/0008/0007/0006 down drops the second-opinion audit table (T48/T53/T54/T57)", rolledT48 === 4 && tableCount() === 0, `${rolledT48}/${tableCount()}`);
    const migrator5 = new Migrator({driver: "sqlite", database: dbPath, directory: fileURLToPath(new URL("../migrations", import.meta.url)), table: "_migrations"});
    await migrator5.connect();
    const rolled = await migrator5.down({step: 1});
    await migrator5.disconnect();
    const rolledColumns = columns();
    check("0005 down removes every diagnostic column (T47)", rolled === 1 && DIAG.every((name) => !rolledColumns.includes(name)), JSON.stringify(rolledColumns));
    check("0005 down keeps the decision columns (T47)", ["id", "verdict", "channel", "ms", "command_name"].every((name) => rolledColumns.includes(name)), JSON.stringify(rolledColumns));
    const migratorUp = new Migrator({driver: "sqlite", database: dbPath, directory: fileURLToPath(new URL("../migrations", import.meta.url)), table: "_migrations"});
    await migratorUp.connect();
    await migratorUp.up();
    await migratorUp.disconnect();
    check("0005 re-applies after a rollback (T47)", DIAG.every((name) => columns().includes(name)), JSON.stringify(columns()));
    check("0006 re-applies after a rollback (T48)", tableCount() === 1, String(tableCount()));
}

// --- 五段签名：新旧异键隔离 + 方向锁（abs-path/硬路径不可学）+ 逐签名归纳 ---
{
    const service = createLearnService(join(dir, "learn-sig5.sqlite3"), {enabled: () => true, threshold: () => 2, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await service.ready;
    // 升级前的存量四段行（哪怕已豁免）与新五段键天然异键、精确匹配永不命中。
    service.db.writeFeature({shape: "bash|pattern-arg|regex-literal|single", allowCount: 3, denyCount: 0, timeoutCount: 0, exempt: true, updatedAt: Date.now()});
    check("legacy 4-segment row does not exempt 5-segment key", !service.isExempt("bash|awk|pattern-arg|regex-literal|single"));
    // abs-path 形态不可学（方向锁：真实路径的放行是授权语义、不是误报）。
    service.record([hit({shapeSig: "bash|cat|arg|abs-path|double", shape: "abs-path", token: "/etc/passwd", commandName: "cat"})], "once");
    service.record([hit({shapeSig: "bash|cat|arg|abs-path|double", shape: "abs-path", token: "/etc/passwd", commandName: "cat"})], "once");
    check("abs-path shape never learns", !service.isExempt("bash|cat|arg|abs-path|double") && service.features().every((item) => item.shape !== "bash|cat|arg|abs-path|double"));
    // 硬路径特征（盘符/UNC/`~/`/`..`）不可学（方向锁）。
    service.record([hit({shapeSig: "pwsh|get-item|arg|abs-path|double", shape: "abs-path", token: "C:\\tmp\\x", commandName: "get-item"})], "once");
    check("hard-path token never learns", service.features().every((item) => item.shape !== "pwsh|get-item|arg|abs-path|double"));
    // 可学形态照常归纳到阈值豁免。
    service.record([hit()], "once");
    service.record([hit()], "once");
    check("learnable shape exempts at threshold", service.isExempt("bash|awk|pattern-arg|regex-literal|single"));
    // 逐签名归纳：一次裁决携带多个签名时同签名只计一次、异签名互不混淆。
    service.record([
        hit({shapeSig: "pwsh||string-content|regex-escape|single", shape: "regex-escape", token: "\\\\target\\\\", commandName: ""}),
        hit({shapeSig: "pwsh||string-content|regex-escape|single", shape: "regex-escape", token: "\\\\target\\\\", commandName: ""}),
        hit({shapeSig: "pwsh||arg|soft-path|none", shape: "soft-path", token: "foo\\bar", commandName: ""})
    ], "once");
    const dup = service.features().find((item) => item.shape === "pwsh||string-content|regex-escape|single");
    check("same-signature hits count once per verdict", dup !== void 0 && dup.allowCount === 1, JSON.stringify(dup));
    const other = service.features().find((item) => item.shape === "pwsh||arg|soft-path|none");
    check("distinct signatures induct independently", other !== void 0 && other.allowCount === 1, JSON.stringify(other));
    // 拒绝回撤同样按签名作用（只回撤被拒的那个形态、不波及兄弟签名）。
    service.record([hit({shapeSig: "pwsh||string-content|regex-escape|single", shape: "regex-escape", token: "\\\\target\\\\", commandName: ""})], "once");
    check("regex-escape exempt at threshold", service.isExempt("pwsh||string-content|regex-escape|single"));
    service.record([hit({shapeSig: "pwsh||arg|soft-path|none", shape: "soft-path", token: "foo\\bar", commandName: ""})], "once");
    check("soft-path exempt at threshold", service.isExempt("pwsh||arg|soft-path|none"));
    service.record([hit({shapeSig: "pwsh||arg|soft-path|none", shape: "soft-path", token: "foo\\bar", commandName: ""})], "user-denied");
    check("user deny revokes only the denied shape", !service.isExempt("pwsh||arg|soft-path|none") && service.isExempt("pwsh||string-content|regex-escape|single"));
    service.close();
}

// --- fail-safe：损坏的 db 降级为不可用 stub（学习丢失、门禁不受影响）---
{
    const badPath = join(dir, "corrupt.sqlite3");
    writeFileSync(badPath, "this is not a sqlite database", "utf8");
    const service = createLearnService(badPath, {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await service.ready;
    check("corrupt db => unavailable stub", service.db.available === false);
    service.record([hit()], "once");
    check("unavailable stub swallows writes", service.features().length === 0 && !service.isExempt("bash|awk|pattern-arg|regex-literal|single"));
    check("unavailable search empty", service.search("awk").length === 0);
    service.close();
}

// --- L2 意图学习（T39）：分层计数 / 自动通过三条件 / 回撤 / auto-approved 不训练 ---
{
    const service = createLearnService(join(dir, "learn-l2.sqlite3"), {enabled: () => true, threshold: () => 2, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await service.ready;
    const input = {tool: "pwsh", commandName: "docker", dir: "D:\\proj"};
    // auto-approved 不回流训练（防自我强化）：L1/L2 都不吃自己的产出。
    service.record([hit()], "auto-approved");
    check("auto-approved never trains L1", service.features().length === 0);
    service.recordPolicy(input, "auto-approved");
    check("auto-approved never trains L2", service.db.policies().length === 0);
    // other-deny（timeout 等）只观察、不进样本（超时噪声不污染学习）。
    service.recordPolicy(input, "timeout");
    check("timeout is not a training sample", service.db.policies().length === 0);
    // 正样本计数：K1-K4 四层键逐层 upsert。
    for (let i = 0; i < 20; i += 1) service.recordPolicy(input, "once");
    const rows = service.db.policies();
    check("four layers counted per verdict", rows.length === 4 && rows.every((row) => row.allowCount === 20 && row.sampleCount === 20 && row.denyCount === 0 && row.active === true), JSON.stringify(rows));
    check("auto-approve ready at threshold", service.shouldAutoApprove(input) === true);
    // 样本不足的新特征不自动通过（fail-closed 回弹窗）。
    check("fresh feature does not auto-approve", service.shouldAutoApprove({tool: "pwsh", commandName: "curl", dir: "D:\\proj"}) === false);
    // 用户拒绝立即回撤：deny 计数 + active=false，K1 永久否决。
    service.recordPolicy(input, "user-denied");
    check("user deny revokes auto-approve", service.shouldAutoApprove(input) === false);
    const k1 = service.db.policies().find((row) => row.featureKey === "pwsh|docker|D:\\proj");
    check("deny counted and revoked", k1 !== void 0 && k1.denyCount === 1 && k1.active === false, JSON.stringify(k1));
    // 组规则 deny 传染：LLM 归并的组被拒过 → 整组不自动通过。
    service.db.writeGroupRule({id: "g1", matcher: {tool: "pwsh", command: "docker*", dir: ""}, sampleCount: 20, allowCount: 19, denyCount: 1, active: true, updatedAt: Date.now()});
    service.reload();
    check("group deny contagion blocks auto-approve", service.shouldAutoApprove({tool: "pwsh", commandName: "docker", dir: "E:\\other"}) === false);
    // 重置：全部学习表清空、重新开始学习。
    check("resetLearnData clears everything", await service.resetLearnData() === true && service.db.policies().length === 0 && service.features().length === 0 && service.db.groupRules().length === 0);
    service.close();
}

// --- T40 自动审批总闸：关闸停免弹窗但学习照常，开闸存量立即生效 ---
{
    let autoApproveOn = false;
    const service = createLearnService(join(dir, "learn-t40.sqlite3"), {enabled: () => true, threshold: () => 2, retentionDays: () => 90, autoApprove: () => autoApproveOn, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await service.ready;
    const input = {tool: "pwsh", commandName: "make", dir: "D:\\proj"};
    const l1hit = () => hit({shapeSig: "pwsh|make|arg|soft-path|none", shape: "soft-path", token: "foo\\bar", commandName: "make"});
    // 关闸期间照常学习：L1 归纳与 L2 计数都继续积累（"关了自动审批还是要继续学习"）。
    for (let i = 0; i < 20; i += 1) {
        service.record([l1hit()], "once");
        service.recordPolicy(input, "once");
    }
    check("gate-off keeps learning L1", service.features().length === 1 && service.features()[0]?.allowCount === 20);
    check("gate-off keeps learning L2", service.db.policies().length === 4 && service.db.policies().every((row) => row.allowCount === 20 && row.sampleCount === 20));
    // 关闸：L1 形态豁免与 L2 意图自动通过一律不作用（每次照常弹窗）。
    check("gate-off blocks L1 exemption", service.isExempt("pwsh|make|arg|soft-path|none") === false);
    check("gate-off blocks L2 auto-approve", service.shouldAutoApprove(input) === false);
    // 开闸：积累的数据立即生效（豁免与自动通过同步恢复）。
    autoApproveOn = true;
    check("gate-on restores L1 exemption", service.isExempt("pwsh|make|arg|soft-path|none") === true);
    check("gate-on restores L2 auto-approve", service.shouldAutoApprove(input) === true);
    service.close();
}

// --- T42 源码文本看守：可选服务（llm / agentDefaultModel）必须经 ctx.get() 取 ---
{
    // cordis 的 proxy get trap 对未 inject 的属性**直接抛** `cannot get property
    // "X" without inject`（不是 undefined，可选链挡不住），而 inject 里加可选服务
    // 会让缺服务的 composition 整个插件不激活（fail-open）。所以这两处只允许走
    // `ctx.get(...)`（ReflectService，不经 get trap）。这条看守钉住装配层不退化。
    const source = readFileSync(fileURLToPath(new URL("../src/host/index.ts", import.meta.url)), "utf8");
    const directAccess = /ctx\s*(?:\?\.)?\.\s*(?:llm|agentDefaultModel)\b/.exec(source);
    check("index.ts 无 ctx.llm / ctx.agentDefaultModel 直访问（T42）", directAccess === null, directAccess?.[0]);
    const bridge = readFileSync(fileURLToPath(new URL("../src/host/llm-bridge.ts", import.meta.url)), "utf8");
    check("llm-bridge 经 services.get 取可选服务", /services\??\.get\(/.test(bridge) && /"(?:llm|agentDefaultModel)"/.test(bridge));
    check("llm-bridge 不直访问 ctx 属性", /ctx\s*(?:\?\.)?\.\s*(?:llm|agentDefaultModel)\b/.test(bridge) === false);
}

// --- T43 整理服务必须看到**就绪后**的学习库（不是装配时的 UNAVAILABLE 快照）---
{
    const dbPath = join(dir, "learn-t43.sqlite3");
    const learn = createLearnService(dbPath, {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await learn.ready;
    learn.db.recordApproval({at: Date.now(), tool: "bash", command: "cat /etc/hosts", commandName: "cat", dir: "/etc", reason: "outside", targets: "/etc/hosts", sensitive: false, verdict: "once", channel: "card", ms: 100, sessionId: "s1", envSnapshot: JSON.stringify({ruleset: SCANNER_RULESET})});
    // T45：组计数来自 K1 精确样本；零样组会被丢弃，所以这里必须先有真实表态。
    for (let i = 0; i < 3; i += 1) learn.recordPolicy({tool: "bash", commandName: "cat", dir: "/etc"}, "once");
    let asked = 0;
    const tidy = createLlmTidyService({
        // 关键：取值函数在装配后才 resolve 成可用库（模拟 index.ts 的装配顺序）。
        db: () => learn.db,
        ready: learn.ready,
        askModel: async () => {
            asked += 1;
            return "{\"groups\":[{\"tool\":\"bash\",\"command\":\"cat\",\"dir\":\"/etc\"}]}";
        },
        resolveDefaultModel: () => ({provider: "p", model: "m"})
    }, {assist: () => true, model: () => "p::m", reasoningEffort: () => "default"});
    const summary = await tidy.run();
    check("tidy sees the ready db (not the assembly-time snapshot)", summary.status === "ok" && summary.appliedCount === 1 && asked === 1, JSON.stringify(summary));
    check("tidy recorded an audit row", learn.db.tidyRuns(5).length === 1 && learn.db.tidyRuns(5)[0].status === "ok");
    learn.close();
}

// --- T43 库不可用时结果文案带**具体原因**（不再是笼统的 db unavailable）---
{
    const badPath = join(dir, "corrupt-t43.sqlite3");
    writeFileSync(badPath, "not a sqlite database", "utf8");
    const learn = createLearnService(badPath, {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await learn.ready;
    const tidy = createLlmTidyService({
        db: () => learn.db,
        ready: learn.ready,
        askModel: async () => "{}",
        resolveDefaultModel: () => ({provider: "p", model: "m"})
    }, {assist: () => true, model: () => "p::m", reasoningEffort: () => "default"});
    const summary = await tidy.run();
    check("unavailable db keeps a concrete cause", summary.status === "failed" && summary.detail.startsWith("db unavailable: ") && summary.detail.length > "db unavailable: ".length, summary.detail);
    learn.close();
}

// --- T45 整理产物质量：零样组不落库 / 纯通配组不落库 / 僵尸组清理 / 目录净化 ---
{
    const learn = createLearnService(join(dir, "learn-t45.sqlite3"), {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await learn.ready;
    const at = Date.now();
    const approval = (commandName: string, dir: string, verdict: string) => learn.db.recordApproval({
        at, tool: "pwsh", command: "Get-ChildItem -Path x", commandName, dir,
        reason: "outside", targets: "[]", sensitive: false, verdict, channel: "panel", ms: 10, sessionId: "s1",
        envSnapshot: JSON.stringify({ruleset: SCANNER_RULESET})
    });
    approval("get-childitem", "D:\\proj", "once");
    approval("docker", "D:\\proj", "once");
    // 旧规则集事件不进入整理样本（目录是旧扫描器算的，可能把模式串当目录）。
    learn.db.recordApproval({
        at, tool: "pwsh", command: "Get-ChildItem -Path x", commandName: "old-rule", dir: "D:\\old-rule",
        reason: "outside", targets: "[]", sensitive: false, verdict: "once", channel: "panel", ms: 10, sessionId: "s1",
        envSnapshot: JSON.stringify({ruleset: "t47"})
    });
    // 扫描器误报的模式串被当 dir 的历史事件：不得进 prompt。
    approval("select-string", "\\target\\", "once");
    learn.recordPolicy({tool: "pwsh", commandName: "get-childitem", dir: "D:\\proj"}, "once");
    learn.recordPolicy({tool: "pwsh", commandName: "docker", dir: "D:\\proj"}, "once");
    // 迁移前的历史行：commandName 为空，靠收紧后的首词推断（猜不出来就空串）。
    approval("", "D:\\proj", "once");

    check("approval event keeps the K1 command name", learn.db.searchApprovals("", 10).some((item) => item.commandName === "get-childitem"), JSON.stringify(learn.db.searchApprovals("", 10).map((item) => item.commandName)));

    let promptUser = "";
    const tidy = createLlmTidyService({
        db: () => learn.db,
        ready: learn.ready,
        askModel: async (_model, _system, user) => {
            promptUser = user;
            return JSON.stringify({groups: [
                // 有效：dir 具体、命令名真实、有 K1 样本。
                {tool: "pwsh", command: "get-childitem", dir: "D:\\proj"},
                // 无效：dir 纯通配（旧 trash 组的形态）。
                {tool: "pwsh", command: "get-childitem", dir: "*"},
                // 无效：工具纯通配。
                {tool: "*", command: "docker", dir: "D:\\proj"},
                // 无效：零样组（命令名不存在于 K1 样本）。
                {tool: "pwsh", command: "made-up-command", dir: "D:\\proj"}
            ]});
        },
        resolveDefaultModel: () => ({provider: "p", model: "m"})
    }, {assist: () => true, model: () => "p::m", reasoningEffort: () => "default"});
    const summary = await tidy.run();
    const rules = learn.db.groupRules();
    check("tidy applies only valid groups", summary.status === "ok" && summary.appliedCount === 1 && rules.length === 1, JSON.stringify({summary, rules}));
    check("zero-sample / wildcard groups never reach the db", rules.every((rule) => rule.sampleCount > 0 && rule.matcher.dir === "D:\\proj" && rule.matcher.tool === "pwsh"), JSON.stringify(rules));
    check("scanner false-positive pattern never reaches the prompt", !promptUser.includes("\\target\\"), promptUser);
    check("old ruleset approval never reaches the prompt", !promptUser.includes("old-rule"), promptUser);
    check("audit reports the dropped counts", summary.detail.includes("dropped"), summary.detail);

    // 僵尸组清理：上一轮留下、本轮未再产出的组必须被删掉。
    learn.db.writeGroupRule({id: "zombie", matcher: {tool: "pwsh", command: "stale", dir: "D:\\old"}, sampleCount: 9, allowCount: 9, denyCount: 0, active: true, updatedAt: at});
    await tidy.run();
    check("stale group from the earlier round is removed", learn.db.groupRules().every((rule) => rule.id !== "zombie"), JSON.stringify(learn.db.groupRules()));
    learn.close();
}

// --- T45 lastRunAt 从审计表恢复（重启后不再立刻白跑一轮）---
{
    const dbPath = join(dir, "learn-t45-tick.sqlite3");
    const learn = createLearnService(dbPath, {enabled: () => true, threshold: () => 3, retentionDays: () => 90, autoApprove: () => true, autoApproveThreshold: () => 0.95, autoApproveMinSamples: () => 5});
    await learn.ready;
    learn.db.recordApproval({at: Date.now(), tool: "pwsh", command: "Get-ChildItem", commandName: "get-childitem", dir: "D:\\proj", reason: "outside", targets: "[]", sensitive: false, verdict: "once", channel: "panel", ms: 10, sessionId: "s1", envSnapshot: JSON.stringify({ruleset: SCANNER_RULESET})});
    learn.db.recordTidyRun({createdAt: Date.now(), model: "p::m", promptDigest: "d", outputJson: "{}", status: "ok", appliedCount: 1});
    let asked = 0;
    const tidy = createLlmTidyService({
        db: () => learn.db,
        ready: learn.ready,
        askModel: async () => {
            asked += 1;
            return "{}";
        },
        resolveDefaultModel: () => ({provider: "p", model: "m"})
    }, {assist: () => true, model: () => "p::m", reasoningEffort: () => "default"});
    tidy.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    check("tick after restart does not re-run immediately (T45)", asked === 0, `asked=${asked}`);
    learn.close();
}

// --- T45 装配看守：审批事件必须落 K1 同源命令名 ---
{
    const source = readFileSync(fileURLToPath(new URL("../src/host/index.ts", import.meta.url)), "utf8");
    const calls = source.match(/recordApproval\(\{[\s\S]*?\}\)/gu) ?? [];
    // T48 起多了一处（模型二次审批放行 `verdict: "llm-approved"` 的审计行），
    // 但"每处都必须落 K1 同源命令名"这条不变。
    check("index.ts 每处 recordApproval 都带 commandName（T45/T48）", calls.length >= 2 && calls.every((call) => /commandName\s*:/u.test(call)), `${calls.length} calls`);
}

// --- T43 装配看守：整理服务必须拿到**取值函数**而不是库对象快照 ---
{
    // `openLearnDb` 是异步的，装配那一刻 `learnService.db` 还是 UNAVAILABLE
    // 快照；把对象直接传进整理服务会让它永远看到 available:false（「立即
    // 整理」恒定 failed — db unavailable）。这条看守钉住装配形态不退化。
    const source = readFileSync(fileURLToPath(new URL("../src/host/index.ts", import.meta.url)), "utf8");
    const snapshotPass = /db\s*:\s*learnService\s*\.\s*db\b/.exec(source);
    check("index.ts 不把 learnService.db 快照直接交给整理服务（T43）", snapshotPass === null, snapshotPass?.[0]);
    check("index.ts 以取值函数 + ready 信号装配整理服务（T43）", /db\s*:\s*\(\s*\)\s*=>\s*learnService\s*\.\s*db\b/u.test(source) && /ready\s*:\s*learnService\s*\.\s*ready\b/u.test(source));
}

// --- T49：模型配置是**插件级通用**的一项，设置页有独属区块 ---
{
    // 三件事必须同时成立，否则"搬出学习分组"就只是文案游戏：
    // 1) 设置页有独立区块标题 `pluginModel.title`；
    // 2) 该区块在「学习与自动整理」面板**之前**（读者顺序即语义顺序）；
    // 3) 学习面板不再引用 `learn.model` / `learn.effort`（否则模型仍嵌在原分组里）。
    const section = readFileSync(fileURLToPath(new URL("../src/client/WorkspaceOnlySection.tsx", import.meta.url)), "utf8");
    const pluginAt = section.indexOf('t("pluginModel.title")');
    const learnAt = section.indexOf('t("learn.title")');
    check("设置页有独立的「插件用模型」区块（T49）", pluginAt >= 0, `pluginModel.title at ${pluginAt}`);
    check("「插件用模型」区块排在「学习与自动整理」之前（T49）", pluginAt >= 0 && learnAt > pluginAt, `plugin=${pluginAt} learn=${learnAt}`);
    check("学习面板不再内嵌模型/推理行（T49）", /learn\.(?:model|effort|modelAuto|effortDefault)\b/u.test(section) === false);
    // Config 层：字段名必须仍是 llmModel / llmReasoningEffort（改名会丢用户已选模型）。
    const indexSource = readFileSync(fileURLToPath(new URL("../src/host/index.ts", import.meta.url)), "utf8");
    check("Config 仍用 llmModel/llmReasoningEffort（改名即丢已选模型，T49）",
        /llmModel:\s*z\.string\(\)\.default\("auto"\)\.volatile\(\)/u.test(indexSource)
        && /llmReasoningEffort:\s*z\.string\(\)\.default\("default"\)\.volatile\(\)/u.test(indexSource));
    check("插件内只有一份模型配置（llmModel 只声明一次，T49）", (indexSource.match(/\bllmModel:/gu) ?? []).length === 1);
    // 两种 LLM 功能都必须读同一字段（整理 + 二次复核）。
    const sectionHasTwoReaders = (indexSource.match(/readVolatile\(config\.llmModel\)/gu) ?? []).length >= 2;
    check("整理与二次复核读同一份插件用模型（T49）", sectionHasTwoReaders);
}

// --- T57：用户删除的组规则=持久屏蔽；整理不再生成；可单条恢复；重置清空 ---
{
    const dbPath = join(dir, "learn-t57.sqlite3");
    const makeLearn = () => createLearnService(dbPath, {
        enabled: () => true,
        threshold: () => 3,
        retentionDays: () => 90,
        autoApprove: () => true,
        autoApproveThreshold: () => 0.95,
        autoApproveMinSamples: () => 5
    });
    const approvalFor = (dir: string) => ({
        at: Date.now(),
        tool: "pwsh",
        command: `Get-ChildItem ${dir}`,
        commandName: "get-childitem",
        dir,
        reason: "outside",
        targets: "[]",
        sensitive: false,
        verdict: "once",
        channel: "panel",
        ms: 10,
        sessionId: "s1",
        envSnapshot: JSON.stringify({ruleset: SCANNER_RULESET})
    });
    const learn = makeLearn();
    await learn.ready;
    const dirA = "D:\\projA";
    const dirB = "D:\\projB";
    learn.db.recordApproval(approvalFor(dirA));
    learn.db.recordApproval(approvalFor(dirB));
    for (let i = 0; i < 5; i += 1) {
        learn.recordPolicy({tool: "pwsh", commandName: "get-childitem", dir: dirA}, "once");
        learn.recordPolicy({tool: "pwsh", commandName: "get-childitem", dir: dirB}, "once");
    }
    const groupA = {tool: "pwsh", command: "get-childitem", dir: dirA};
    const groupB = {tool: "pwsh", command: "get-childitem", dir: dirB};
    let groups: Array<{tool: string; command: string; dir: string}> = [groupA, groupB];
    const ask = async (): Promise<string> => JSON.stringify({groups});
    const tidyOptions = {assist: () => true, model: () => "p::m", reasoningEffort: () => "default"};
    const tidy = createLlmTidyService({
        db: () => learn.db,
        ready: learn.ready,
        askModel: ask,
        resolveDefaultModel: () => ({provider: "p", model: "m"})
    }, tidyOptions);
    const first = await tidy.run();
    check("T57 first tidy writes both groups", first.status === "ok" && first.appliedCount === 2 && learn.db.groupRules().length === 2, JSON.stringify(first));
    const ruleA = learn.db.groupRules().find((rule) => rule.matcher.dir === dirA);
    check("T57 group A exists before delete", ruleA !== undefined);
    const removedA = ruleA === undefined ? false : learn.db.suppressGroupRule(ruleA.id);
    learn.reload();
    check("T57 user delete removes A and keeps a tombstone",
        removedA && learn.db.groupRules().every((rule) => rule.matcher.dir !== dirA) && learn.db.groupRuleTombstones().some((tombstone) => tombstone.matcher.dir === dirA),
        JSON.stringify(learn.db.groupRuleTombstones()));
    check("T57 deleting a missing id returns false", learn.db.suppressGroupRule("no-such-id") === false);
    const second = await tidy.run();
    check("T57 next tidy suppresses A and keeps B",
        second.status === "ok" && second.appliedCount === 1 && learn.db.groupRules().length === 1 && learn.db.groupRules()[0].matcher.dir === dirB && second.detail.includes("suppressed 1 groups"),
        JSON.stringify({second, rules: learn.db.groupRules()}));
    // 模型把被删组改写成更大的匹配范围（命令前缀 + 目录前缀）：与 A 的 K1 样本重叠 → 同样抑制。
    groups = [{tool: "pwsh", command: "get-*", dir: "D:\\proj*"}];
    const regrouped = await tidy.run();
    check("T57 overlapping rewritten group is suppressed",
        regrouped.appliedCount === 0 && regrouped.detail.includes("suppressed 1 groups") && learn.db.groupRules().every((rule) => rule.matcher.dir !== "D:\\proj*"),
        JSON.stringify({regrouped, rules: learn.db.groupRules()}));
    learn.close();
    // 模拟进程重启：同一数据库路径重新打开，屏蔽记录仍在。
    const reopened = makeLearn();
    await reopened.ready;
    groups = [groupA];
    const tidyAfterRestart = createLlmTidyService({
        db: () => reopened.db,
        ready: reopened.ready,
        askModel: ask,
        resolveDefaultModel: () => ({provider: "p", model: "m"})
    }, tidyOptions);
    const third = await tidyAfterRestart.run();
    check("T57 tombstone survives restart",
        third.appliedCount === 0 && third.detail.includes("suppressed 1 groups") && reopened.db.groupRules().every((rule) => rule.matcher.dir !== dirA) && reopened.db.groupRuleTombstones().length === 1,
        JSON.stringify({third, tombstones: reopened.db.groupRuleTombstones()}));
    const tombstoneA = reopened.db.groupRuleTombstones()[0];
    const restored = tombstoneA === undefined ? {restored: false, rebuilt: false} : restoreSuppressedGroup(reopened.db, tombstoneA.id);
    reopened.reload();
    const ruleAAfter = reopened.db.groupRules().find((rule) => rule.matcher.dir === dirA);
    check("T57 restore rebuilds A from real samples and clears its tombstone",
        restored.restored && restored.rebuilt && reopened.db.groupRuleTombstones().length === 0 && ruleAAfter !== undefined && ruleAAfter.sampleCount === 5 && ruleAAfter.allowCount === 5,
        JSON.stringify({restored, rules: reopened.db.groupRules()}));
    groups = [groupA, groupB];
    const afterRestore = await tidyAfterRestart.run();
    check("T57 A can be generated again after restore", afterRestore.status === "ok" && afterRestore.appliedCount === 2 && reopened.db.groupRules().length === 2, JSON.stringify(afterRestore));
    const reset = await reopened.resetLearnData();
    check("T57 reset clears tombstones and group rules", reset && reopened.db.groupRuleTombstones().length === 0 && reopened.db.groupRules().length === 0);
    // 重置清空了全部学习数据（含样本）：重新积累 A 的真实表态后，A 才能再次被整理产出。
    reopened.db.recordApproval(approvalFor(dirA));
    for (let i = 0; i < 5; i += 1) {
        reopened.recordPolicy({tool: "pwsh", commandName: "get-childitem", dir: dirA}, "once");
    }
    groups = [groupA];
    const afterReset = await tidyAfterRestart.run();
    check("T57 A can be generated again after reset", afterReset.status === "ok" && afterReset.appliedCount === 1 && reopened.db.groupRules().length === 1, JSON.stringify(afterReset));
    reopened.close();
}

// --- T57-2：删除/恢复必须同步影响当前进程的 L2 组先验缓存（reload） ---
{
    const cacheLearn = createLearnService(join(dir, "learn-t57-cache.sqlite3"), {
        enabled: () => true,
        threshold: () => 3,
        retentionDays: () => 90,
        autoApprove: () => true,
        autoApproveThreshold: () => 0.8,
        autoApproveMinSamples: () => 5
    });
    await cacheLearn.ready;
    const variant = {tool: "pwsh", commandName: "get-childitem", dir: "D:\\cacheA"};
    cacheLearn.recordPolicy(variant, "once");
    for (let i = 0; i < 5; i += 1) cacheLearn.recordPolicy({tool: "pwsh", commandName: "get-childitem", dir: "D:\\cacheB"}, "once");
    check("T57-2 no group prior: lone variant below sample gate", cacheLearn.shouldAutoApprove(variant) === false);
    cacheLearn.db.writeGroupRule({
        id: "cache-group",
        matcher: {tool: "pwsh", command: "get-childitem", dir: "D:\\cache*"},
        sampleCount: 6,
        allowCount: 6,
        denyCount: 0,
        active: true,
        updatedAt: Date.now()
    });
    cacheLearn.reload();
    check("T57-2 group prior enables auto-approve for the variant", cacheLearn.shouldAutoApprove(variant) === true);
    const deleted = cacheLearn.db.suppressGroupRule("cache-group");
    cacheLearn.reload();
    const tomb = cacheLearn.db.groupRuleTombstones()[0];
    check("T57-2 deleting the group (and reloading) removes its prior from L2 cache",
        deleted && tomb !== undefined && cacheLearn.shouldAutoApprove(variant) === false,
        JSON.stringify({tomb, rules: cacheLearn.db.groupRules()}));
    const restored = tomb === undefined ? {restored: false, rebuilt: false} : restoreSuppressedGroup(cacheLearn.db, tomb.id);
    cacheLearn.reload();
    check("T57-2 restoring rebuilds real counts and L2 uses the prior again",
        restored.restored && restored.rebuilt && cacheLearn.shouldAutoApprove(variant) === true && cacheLearn.db.groupRules().length === 1 && cacheLearn.db.groupRules()[0].sampleCount === 6,
        JSON.stringify({restored, rules: cacheLearn.db.groupRules()}));
    cacheLearn.close();
}

// --- T57 装配看守：用户删除走 suppressGroupRule + reload；僵尸清理不写屏蔽 ---
{
    const indexSource = readFileSync(fileURLToPath(new URL("../src/host/index.ts", import.meta.url)), "utf8");
    const removeAt = indexSource.indexOf("removeLlmGroupRule: (id) => {");
    const removeEnd = indexSource.indexOf("llmGroupRuleTombstones:", removeAt);
    const removeBlock = removeAt >= 0 && removeEnd > removeAt ? indexSource.slice(removeAt, removeEnd) : "";
    check("T57 index.ts removeLlmGroupRule 写屏蔽并 reload", /suppressGroupRule\(/.test(removeBlock) && /learnService\.reload\(\)/.test(removeBlock), removeBlock.slice(0, 200));
    check("T57 index.ts 删除分支不再调用纯删除 removeGroupRule", /db\.removeGroupRule\(/.test(removeBlock) === false);
    const restoreAt = indexSource.indexOf("restoreLlmGroupRule: (id) => {");
    const restoreEnd = indexSource.indexOf("secondOpinionEvents:", restoreAt);
    const restoreBlock = restoreAt >= 0 && restoreEnd > restoreAt ? indexSource.slice(restoreAt, restoreEnd) : "";
    check("T57 index.ts restoreLlmGroupRule 接 restoreSuppressedGroup 并 reload", /restoreSuppressedGroup\(/.test(restoreBlock) && /learnService\.reload\(\)/.test(restoreBlock), restoreBlock.slice(0, 200));
    const tidySource = readFileSync(fileURLToPath(new URL("../src/host/llm-tidy.ts", import.meta.url)), "utf8");
    const zombieAt = tidySource.indexOf("本轮没再产出的旧组");
    const zombieEnd = tidySource.indexOf("lastRunAt = at;", zombieAt);
    const zombieBlock = zombieAt >= 0 && zombieEnd > zombieAt ? tidySource.slice(zombieAt, zombieEnd) : "";
    check("T57 llm-tidy 僵尸清理只用 removeGroupRule（不写屏蔽）", /removeGroupRule\(rule\.id\)/.test(zombieBlock) && !/suppressGroupRule/.test(zombieBlock), zombieBlock.slice(0, 160));
}

console.log(`${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;
