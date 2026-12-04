/**
 * second-opinion.ts 单点测试（指纹/提示词/输出解析/登记/令牌/开关）。
 *
 * 服务级集成（真实 sqlite 迁移 + 审计落库 + LLM 桩的完整流程）在
 * `scripts/verify-second-opinion.ts`。
 */
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {buildSecondOpinionPrompt, createSecondOpinionService, parseSecondOpinionOutput, stableArgsFingerprint} from "../src/host/second-opinion.ts";
import type {RejectionRecord} from "../src/host/second-opinion.ts";
import {unavailableDb} from "../src/host/learn-db.ts";
import type {SecondOpinionEvent} from "../src/host/learn-db.ts";
import type {ModelRef} from "../src/host/llm-tidy.ts";

/** 记录写入的审计 stub（开关关闭时必须保持 0 条）。 */
function recordingDb(): {db: ReturnType<typeof unavailableDb>; rows: SecondOpinionEvent[]} {
    const rows: SecondOpinionEvent[] = [];
    const db = {
        ...unavailableDb("test stub"),
        recordSecondOpinion(event: Omit<SecondOpinionEvent, "id">): void {
            rows.push({id: `row-${rows.length}`, ...event});
        }
    };
    return {db, rows};
}

/** 一个永远返回固定文本的模型桩，并记录调用次数。 */
function stubModel(text: string | (() => string)): {askModel: () => Promise<string>; calls: () => number} {
    let calls = 0;
    return {
        askModel: async () => {
            calls += 1;
            return typeof text === "function" ? text() : text;
        },
        calls: () => calls
    };
}

const model: ModelRef = {provider: "p", model: "m"};

/** 一条超时登记（review 的输入前提）。 */
function timeoutRecord(over: Partial<RejectionRecord> = {}): RejectionRecord {
    return {
        rootId: "root-1",
        sessionId: "s-1",
        tool: "read",
        fingerprint: stableArgsFingerprint({path: "C:\\outside\\a.txt"}),
        argsJson: "{\"path\":\"C:\\\\outside\\\\a.txt\"}",
        denyCause: "timeout",
        denyCode: "workspace-only/timeout",
        reason: "read is outside the workspace",
        targets: "[\"C:\\\\outside\\\\a.txt\"]",
        sensitive: false,
        at: Date.now(),
        ...over
    };
}

describe("stableArgsFingerprint（一次性令牌的绑定键）", () => {
    it("键序无关：同值的不同键序得到同一指纹", () => {
        assert.equal(
            stableArgsFingerprint({a: 1, b: {c: 2, d: 3}}),
            stableArgsFingerprint({b: {d: 3, c: 2}, a: 1})
        );
    });

    it("内容不同则指纹不同（不能被脱敏截断撞成同一个）", () => {
        const long = "x".repeat(2000);
        const a = stableArgsFingerprint({path: "p", content: `${long}A`});
        const b = stableArgsFingerprint({path: "p", content: `${long}B`});
        assert.notEqual(a, b);
        assert.equal(a.length, 64);
    });

    it("环引用不抛（折叠为 <cycle>）", () => {
        const cyclic: Record<string, unknown> = {a: 1};
        cyclic.self = cyclic;
        assert.equal(stableArgsFingerprint(cyclic).length, 64);
    });
});

describe("parseSecondOpinionOutput（严格解析：不可解析=不通过）", () => {
    it("合法 approve / reject 都取 verdict 与 reason", () => {
        assert.deepEqual(parseSecondOpinionOutput('{"verdict":"approve","reason":"只读构建产物"}'), {verdict: "approve", reason: "只读构建产物"});
        assert.deepEqual(parseSecondOpinionOutput('{"verdict":"REJECT","reason":"删除系统目录"}'), {verdict: "reject", reason: "删除系统目录"});
    });

    it("容忍 ```json 围栏（模型常见输出习惯）", () => {
        assert.deepEqual(parseSecondOpinionOutput('```json\n{"verdict":"approve","reason":"ok"}\n```'), {verdict: "approve", reason: "ok"});
    });

    it("非法 JSON / 缺 verdict / 未知值 / 空串一律 undefined", () => {
        assert.equal(parseSecondOpinionOutput(""), void 0);
        assert.equal(parseSecondOpinionOutput("not json"), void 0);
        assert.equal(parseSecondOpinionOutput("{}"), void 0);
        assert.equal(parseSecondOpinionOutput('{"verdict":"也许"}'), void 0);
        assert.equal(parseSecondOpinionOutput("[]"), void 0);
    });

    it("reason 里的控制字符被剥掉、长度受限（记录不被写脏）", () => {
        const parsed = parseSecondOpinionOutput(JSON.stringify({verdict: "reject", reason: `a\u0000b\u0007c\n\n${"x".repeat(900)}`}));
        assert.ok(parsed !== void 0);
        assert.equal(parsed.reason.includes("\u0000"), false);
        assert.equal(parsed.reason.length <= 512, true);
    });
});

describe("buildSecondOpinionPrompt（隐私面：内容类字段只留长度）", () => {
    it("正文不进 prompt（只出现 <omitted: N chars>）", () => {
        const record = timeoutRecord({argsJson: "{\"path\":\"C:\\\\x\",\"content\":\"<omitted: 12 chars>\"}"});
        const prompt = buildSecondOpinionPrompt(record);
        assert.equal(prompt.user.includes("<omitted: 12 chars>"), true);
        assert.equal(prompt.system.includes("超时"), true);
        assert.equal(prompt.user.includes("timeout"), true);
    });

    it("prompt 明确告知「不是用户拒绝」（模型不会把它当用户授权）", () => {
        const prompt = buildSecondOpinionPrompt(timeoutRecord());
        assert.equal(prompt.user.includes("不是用户拒绝"), true);
    });
});

describe("createSecondOpinionService：开关关闭 = 零 LLM、零写库", () => {
    it("enabled() 为 false 时 review() 立即返回 disabled，不发 LLM、不写记录", async () => {
        const {db, rows} = recordingDb();
        const stub = stubModel('{"verdict":"approve","reason":"ok"}');
        const service = createSecondOpinionService({
            db: () => db,
            askModel: stub.askModel,
            resolveDefaultModel: () => model
        }, {enabled: () => false, model: () => "p::m", reasoningEffort: () => "default"});
        const result = await service.review({tool: "read", sessionId: "s-1", rootId: "root-1"});
        assert.equal(result.status, "disabled");
        assert.equal(result.approved, false);
        assert.equal(stub.calls(), 0);
        assert.equal(rows.length, 0);
    });
});

describe("createSecondOpinionService：登记与令牌", () => {
    const service = () => createSecondOpinionService({
        db: () => unavailableDb("stub"),
        askModel: async () => '{"verdict":"approve","reason":"ok"}',
        resolveDefaultModel: () => model
    }, {enabled: () => true, model: () => "p::m", reasoningEffort: () => "default"});

    it("登记后可 match；forget 后 match 为空（用户拒绝清除超时登记）", () => {
        const svc = service();
        svc.remember({rootId: "r", sessionId: "s", tool: "read", args: {p: 1}, reason: "r", targets: ["t"], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
        assert.equal(svc.match({rootId: "r", tool: "read"})?.tool, "read");
        svc.forget({rootId: "r", tool: "read", fingerprint: stableArgsFingerprint({p: 1})});
        assert.equal(svc.match({rootId: "r", tool: "read"}), void 0);
    });

    it("同血缘根最多保留 8 条登记（只留最近的）", () => {
        const svc = service();
        for (let i = 0; i < 12; i += 1) {
            svc.remember({rootId: "r", sessionId: "s", tool: `tool-${i}`, args: {i}, reason: "r", targets: ["t"], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
        }
        assert.equal(svc.rejectionCount(), 8);
        // 最新一条仍在。
        assert.equal(svc.match({rootId: "r", tool: "tool-11"})?.tool, "tool-11");
    });

    it("令牌一次性：consume 成功一次后失效", () => {
        const svc = service();
        const fingerprint = stableArgsFingerprint({p: 1});
        const token = svc.grant({rootId: "r", tool: "read", fingerprint});
        assert.notEqual(token, "");
        assert.equal(svc.consume({rootId: "r", tool: "read", fingerprint, sensitiveHit: false}), true);
        assert.equal(svc.consume({rootId: "r", tool: "read", fingerprint, sensitiveHit: false}), false);
    });

    it("令牌绑定工具与指纹：换个工具或换个参数都不放行", () => {
        const svc = service();
        const fingerprint = stableArgsFingerprint({p: 1});
        svc.grant({rootId: "r", tool: "read", fingerprint});
        assert.equal(svc.consume({rootId: "r", tool: "pwsh", fingerprint, sensitiveHit: false}), false);
        assert.equal(svc.consume({rootId: "r", tool: "read", fingerprint: stableArgsFingerprint({p: 2}), sensitiveHit: false}), false);
        assert.equal(svc.consume({rootId: "other-root", tool: "read", fingerprint, sensitiveHit: false}), false);
    });

    it("敏感命中永不消费令牌（令牌留着等非敏感重试）", () => {
        const svc = service();
        const fingerprint = stableArgsFingerprint({p: 1});
        svc.grant({rootId: "r", tool: "read", fingerprint});
        assert.equal(svc.consume({rootId: "r", tool: "read", fingerprint, sensitiveHit: true}), false);
        assert.equal(svc.tokenCount(), 1);
        assert.equal(svc.consume({rootId: "r", tool: "read", fingerprint, sensitiveHit: false}), true);
    });
});

describe("createSecondOpinionService：复核流程", () => {
    const build = (text: string | (() => string), rows: SecondOpinionEvent[], enabled = true) => {
        const stub = stubModel(text);
        const {db} = recordingDb();
        const svc = createSecondOpinionService({
            db: () => db,
            askModel: async (_model, _system, _user) => stub.askModel(),
            resolveDefaultModel: () => model
        }, {enabled: () => enabled, model: () => "p::m", reasoningEffort: () => "default"});
        void rows;
        return {svc, stub};
    };

    it("没有登记 → no-timeout（不调模型）", async () => {
        const {svc, stub} = build('{"verdict":"approve","reason":"ok"}', []);
        const result = await svc.review({tool: "read", sessionId: "s", rootId: "r"});
        assert.equal(result.status, "no-timeout");
        assert.equal(stub.calls(), 0);
    });

    it("敏感登记 → sensitive（不调模型）", async () => {
        const {svc, stub} = build('{"verdict":"approve","reason":"ok"}', []);
        svc.remember({rootId: "r", sessionId: "s", tool: "read", args: {p: 1}, reason: "r", targets: ["t"], sensitive: true, denyCause: "timeout", denyCode: "workspace-only/timeout"});
        const result = await svc.review({tool: "read", sessionId: "s", rootId: "r"});
        assert.equal(result.status, "sensitive");
        assert.equal(stub.calls(), 0);
    });

    it("参数与登记不符 → args-mismatch（不调模型）", async () => {
        const {svc, stub} = build('{"verdict":"approve","reason":"ok"}', []);
        svc.remember({rootId: "r", sessionId: "s", tool: "read", args: {p: 1}, reason: "r", targets: ["t"], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
        const result = await svc.review({tool: "read", args: {p: 2}, sessionId: "s", rootId: "r"});
        assert.equal(result.status, "args-mismatch");
        assert.equal(stub.calls(), 0);
    });

    it("approve → 发令牌且 approved=true；reject → 无令牌", async () => {
        const approve = build('{"verdict":"approve","reason":"只读"}', []);
        approve.svc.remember({rootId: "r", sessionId: "s", tool: "read", args: {p: 1}, reason: "r", targets: ["t"], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
        const ok = await approve.svc.review({tool: "read", args: {p: 1}, sessionId: "s", rootId: "r"});
        assert.equal(ok.status, "approved");
        assert.equal(ok.approved, true);
        assert.notEqual(ok.token, "");
        assert.equal(ok.reasoning, "只读");

        const reject = build('{"verdict":"reject","reason":"删除系统目录"}', []);
        reject.svc.remember({rootId: "r", sessionId: "s", tool: "read", args: {p: 1}, reason: "r", targets: ["t"], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
        const no = await reject.svc.review({tool: "read", args: {p: 1}, sessionId: "s", rootId: "r"});
        assert.equal(no.status, "rejected");
        assert.equal(no.approved, false);
        assert.equal(no.token, "");
    });

    it("模型输出不可解析 → invalid-output（按不通过）；模型抛错 → llm-error", async () => {
        const bad = build("我觉得可以", []);
        bad.svc.remember({rootId: "r", sessionId: "s", tool: "read", args: {p: 1}, reason: "r", targets: ["t"], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
        const parsed = await bad.svc.review({tool: "read", args: {p: 1}, sessionId: "s", rootId: "r"});
        assert.equal(parsed.status, "invalid-output");
        assert.equal(parsed.approved, false);

        const throwing = createSecondOpinionService({
            db: () => unavailableDb("stub"),
            askModel: async () => {
                throw new Error("boom");
            },
            resolveDefaultModel: () => model
        }, {enabled: () => true, model: () => "p::m", reasoningEffort: () => "default"});
        throwing.remember({rootId: "r", sessionId: "s", tool: "read", args: {p: 1}, reason: "r", targets: ["t"], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
        const failed = await throwing.review({tool: "read", args: {p: 1}, sessionId: "s", rootId: "r"});
        assert.equal(failed.status, "llm-error");
        assert.equal(failed.approved, false);
    });

    it("没有可用模型 → no-model（不调模型）", async () => {
        const {db} = recordingDb();
        let calls = 0;
        const svc = createSecondOpinionService({
            db: () => db,
            askModel: async () => {
                calls += 1;
                return "{}";
            },
            resolveDefaultModel: () => void 0
        }, {enabled: () => true, model: () => "p::m", reasoningEffort: () => "default"});
        svc.remember({rootId: "r", sessionId: "s", tool: "read", args: {p: 1}, reason: "r", targets: ["t"], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
        // "p::m" 显式指定，因此这里不会走 no-model——改用一个非法配置验证分支。
        const broken = createSecondOpinionService({
            db: () => db,
            askModel: async () => {
                calls += 1;
                return "{}";
            },
            resolveDefaultModel: () => void 0
        }, {enabled: () => true, model: () => "bad-config", reasoningEffort: () => "default"});
        broken.remember({rootId: "r", sessionId: "s", tool: "read", args: {p: 1}, reason: "r", targets: ["t"], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
        const result = await broken.review({tool: "read", args: {p: 1}, sessionId: "s", rootId: "r"});
        assert.equal(result.status, "no-model");
        assert.equal(calls, 0);
    });

    it("每次调用恰好写一行审计（含提示词原文与模型返回）", async () => {
        const rows: SecondOpinionEvent[] = [];
        const db = {
            ...unavailableDb("stub"),
            recordSecondOpinion(event: Omit<SecondOpinionEvent, "id">): void {
                rows.push({id: `row-${rows.length}`, ...event});
            }
        };
        const svc = createSecondOpinionService({
            db: () => db,
            askModel: async () => '{"verdict":"approve","reason":"只读构建产物"}',
            resolveDefaultModel: () => model
        }, {enabled: () => true, model: () => "p::m", reasoningEffort: () => "default"});
        svc.remember({rootId: "r", sessionId: "s-9", tool: "read", args: {p: 1}, reason: "outside", targets: ["t"], sensitive: false, denyCause: "timeout", denyCode: "workspace-only/timeout"});
        await svc.review({tool: "read", args: {p: 1}, sessionId: "s-9", rootId: "r"});
        assert.equal(rows.length, 1);
        const row = rows[0];
        assert.equal(row.status, "approved");
        assert.equal(row.verdict, "approve");
        assert.equal(row.denyCause, "timeout");
        assert.equal(row.denyCode, "workspace-only/timeout");
        assert.equal(row.switchOn, true);
        assert.equal(row.sessionId, "s-9");
        assert.equal(row.tool, "read");
        assert.equal(row.promptSystem.length > 0, true);
        assert.equal(row.promptUser.includes("被审批工具：read"), true);
        assert.equal(row.output.includes("approve"), true);
        assert.equal(row.reasoning, "只读构建产物");
        assert.equal(row.tokenId !== "", true);
        assert.equal(Number.isFinite(row.ms), true);
        assert.equal(row.error, "");
    });
});
