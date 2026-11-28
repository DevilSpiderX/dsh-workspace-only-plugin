/**
 * 审批诊断层（T47）单点测试：`approval-audit.ts` 的三个纯函数。
 *
 * 测的是**审计数据的可信度**，不是门禁行为：
 * - `sanitizeArgsForAudit` 绝不把文件正文写进审计库（内容类键只留长度）；
 * - `explainApprovalRow` 在缺基准时不下结论（不伪造"当时判错"），在规则集
 *   不一致时也不下结论（旧规则判的不能拿新规则判对错）；
 * - T46 的 `/c` 典型误判：记录里 `hitRule=outside-absolute`、当前重算无条目
 *   → `expected=allow` 且 `misjudged=true`。
 */
import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {buildEnvSnapshot, buildGateLayers, explainApprovalRow, sanitizeArgsForAudit} from "../src/host/approval-audit.ts";
import {SCANNER_RULESET} from "../src/host/scanner.ts";
import {initSyntaxParsers} from "../src/host/shell-syntax.ts";

const ROOT = "C:\\Code\\internal\\business-platform-server-wt1";

describe("sanitizeArgsForAudit（审计参数净化）", () => {
    it("内容类键只留长度，绝不写入正文", () => {
        const json = sanitizeArgsForAudit({file_path: "a.txt", content: "SECRET-BODY", newString: "x", oldString: "yy"});
        assert.ok(!json.includes("SECRET-BODY"));
        assert.ok(json.includes("<omitted: 11 chars>"));
        const parsed = JSON.parse(json) as Record<string, string>;
        assert.equal(parsed.file_path, "a.txt");
    });

    it("长串截断并注明原长，嵌套/数组保持结构", () => {
        const long = "a".repeat(600);
        const parsed = JSON.parse(sanitizeArgsForAudit({command: long, list: [1, "b"]})) as Record<string, unknown>;
        assert.equal(typeof parsed.command, "string");
        assert.ok((parsed.command as string).includes("…<+88 chars>"));
        assert.deepEqual(parsed.list, [1, "b"]);
    });

    it("循环/异常输入降级为 {}", () => {
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        const json = sanitizeArgsForAudit(cyclic);
        assert.ok(json.startsWith("{"));
    });
});

describe("buildGateLayers / buildEnvSnapshot（判定上下文）", () => {
    it("gate_layers 记录各前置层的布尔结论与档位", () => {
        const layers = JSON.parse(buildGateLayers({
            scope: "ask",
            enabled: true,
            genericScan: false,
            realpathCheck: true,
            whitelisted: false,
            outsideReadsPass: false,
            learnedExempt: false,
            autoApprove: false,
            sensitive: false,
            autoApproveSensitive: false
        })) as Record<string, unknown>;
        assert.equal(layers.scope, "ask");
        assert.equal(layers.realpathCheck, true);
        assert.equal(layers.outsideReadsPass, false);
    });

    it("env_snapshot 带规则集与语法层状态", () => {
        const env = JSON.parse(buildEnvSnapshot({config: {scanAllTools: false}})) as Record<string, unknown>;
        assert.equal(env.ruleset, SCANNER_RULESET);
        assert.equal(typeof env.plugin, "string");
        assert.equal(typeof env.syntax, "string");
        assert.deepEqual(env.config, {scanAllTools: false});
    });
});

describe("explainApprovalRow（离线回放）", () => {
    it("T46 的 cmd /c：记录判过绝对路径，当前重算无条目 → 误判", async () => {
        await initSyntaxParsers();
        const explanation = explainApprovalRow({
            tool: "pwsh",
            command: "cmd /c \"mvnw.cmd -o test\"",
            root: ROOT,
            dialect: "pwsh",
            token: "/c",
            shapeSig: "pwsh|cmd|arg|abs-path|none",
            hitReason: "outside",
            hitRule: "outside-absolute",
            scanSource: "ast",
            ruleset: SCANNER_RULESET,
            verdict: "timeout"
        });
        assert.equal(explanation.replayable, true);
        assert.equal(explanation.expected, "allow");
        assert.equal(explanation.misjudged, true);
        assert.equal(explanation.recomputed.length, 0);
        assert.ok(explanation.note.includes("command switch"));
    });

    it("真实越界路径仍判 ask、不算误判", () => {
        const explanation = explainApprovalRow({
            tool: "pwsh",
            command: "type C:\\Windows\\win.ini",
            root: ROOT,
            dialect: "pwsh",
            token: "C:\\Windows\\win.ini",
            hitRule: "outside-absolute",
            hitReason: "outside",
            ruleset: SCANNER_RULESET,
            verdict: "once"
        });
        assert.equal(explanation.expected, "ask");
        assert.equal(explanation.misjudged, false);
        assert.equal(explanation.recomputed.length, 1);
    });

    it("老行没有 root：不可回放、不下判断", () => {
        const explanation = explainApprovalRow({tool: "pwsh", command: "cmd /c x", root: "", token: "/c", hitRule: "outside-absolute", verdict: "timeout"});
        assert.equal(explanation.replayable, false);
        assert.equal(explanation.expected, "unknown");
        assert.equal(explanation.misjudged, null);
        assert.ok(explanation.note.includes("no `root`"));
    });

    it("规则集不一致：不把差异读成误判", () => {
        const explanation = explainApprovalRow({
            tool: "pwsh",
            command: "cmd /c \"mvnw.cmd -o test\"",
            root: ROOT,
            dialect: "pwsh",
            token: "/c",
            hitRule: "outside-absolute",
            hitReason: "outside",
            ruleset: "t45",
            verdict: "timeout"
        });
        assert.equal(explanation.expected, "allow");
        assert.equal(explanation.misjudged, null);
        assert.ok(explanation.note.includes("ruleset"));
    });

    it("非 shell 工具用净化后的参数回放", () => {
        const explanation = explainApprovalRow({
            tool: "read",
            command: "",
            root: ROOT,
            toolArgs: JSON.stringify({file_path: "C:\\Windows\\win.ini"}),
            token: "C:\\Windows\\win.ini",
            hitRule: "outside-absolute",
            hitReason: "outside",
            ruleset: SCANNER_RULESET,
            verdict: "once"
        });
        assert.equal(explanation.replayable, true);
        assert.equal(explanation.expected, "ask");
        assert.equal(explanation.recomputed[0]?.scanSource, "tool-arg");
    });
});
