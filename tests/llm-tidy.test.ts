/**
 * llm-tidy.ts 单点测试（LLM 整理产物的校验/组计数/模型路由）：服务级
 * 流程（防抖/审计/fail-safe）在 `scripts/verify-learn.ts`。
 */
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
    buildTidyPrompt,
    commandNameOf,
    computeGroupCounts,
    conflictsWithSuppressedGroup,
    createLlmTidyService,
    looksLikeDir,
    parseTidyOutput,
    resolveTidyModel,
    restoreSuppressedGroup
} from "../src/host/llm-tidy.ts";
import {unavailableDb} from "../src/host/learn-db.ts";
import type {ApprovalEvent, LearnDb, LearnedPolicy, LlmGroupRule, LlmGroupRuleTombstone} from "../src/host/learn-db.ts";
import {SCANNER_RULESET} from "../src/host/scanner.ts";

describe("parseTidyOutput（LLM 输出严格校验：只信三段 glob）", () => {
    it("合法输出取 matcher 三段，数字字段一律无视（LLM 无法虚报计数）", () => {
        const parsed = parseTidyOutput('{"groups":[{"tool":"pwsh","command":"docker*","dir":"C:\\\\proj","sampleCount":999,"allowCount":999,"denyCount":0}]}');
        assert.ok(parsed !== void 0);
        assert.equal(parsed.matchers.length, 1);
        assert.equal(parsed.matchers[0].tool, "pwsh");
        assert.equal(parsed.matchers[0].command, "docker*");
        assert.equal(parsed.matchers[0].dir, "C:\\proj");
        assert.equal(parsed.dropped, 0);
    });

    it("非法 JSON / 非对象 / 空 groups 一律弃用整轮", () => {
        assert.equal(parseTidyOutput("not json"), void 0);
        assert.equal(parseTidyOutput("42"), void 0);
        assert.equal(parseTidyOutput('{"groups":[]}'), void 0);
    });

    it("三段全空=匹配一切的废规则，逐组丢弃（无有效组时整轮 failed）", () => {
        const parsed = parseTidyOutput('{"groups":[{"tool":"","command":"","dir":""}]}');
        assert.ok(parsed !== void 0);
        assert.equal(parsed.matchers.length, 0);
        assert.equal(parsed.dropped, 1);
    });

    it("T45：dir 是安全关键维度——纯通配/空串的组一律丢弃", () => {
        const parsed = parseTidyOutput(JSON.stringify({groups: [
            {tool: "pwsh", command: "docker*", dir: "*"},
            {tool: "pwsh", command: "docker*", dir: ""},
            {tool: "pwsh", command: "docker*", dir: "?*"},
            {tool: "pwsh", command: "docker*", dir: "C:\\proj"}
        ]}));
        assert.ok(parsed !== void 0);
        assert.deepEqual(parsed.matchers.map((m) => m.dir), ["C:\\proj"]);
        assert.equal(parsed.dropped, 3);
    });

    it("T45：tool 与 command 也不允许纯通配（跨工具/跨命令泛化）", () => {
        const parsed = parseTidyOutput(JSON.stringify({groups: [
            {tool: "*", command: "docker*", dir: "C:\\proj"},
            {tool: "", command: "docker*", dir: "C:\\proj"},
            {tool: "pwsh", command: "*", dir: "C:\\proj"},
            {tool: "pwsh", command: "", dir: "C:\\proj"}
        ]}));
        assert.ok(parsed !== void 0);
        assert.equal(parsed.matchers.length, 0);
        assert.equal(parsed.dropped, 4);
    });

    it("超组数弃用整轮；超长 glob / 不安全字符只丢该组", () => {
        const many = {groups: Array.from({length: 51}, () => ({tool: "pwsh", command: "x", dir: "C:\\p"}))};
        assert.equal(parseTidyOutput(JSON.stringify(many)), void 0);
        const mix = parseTidyOutput(JSON.stringify({groups: [
            {tool: "pwsh", command: "中文*", dir: "C:\\p"},
            {tool: "pwsh", command: "x".repeat(257), dir: "C:\\p"},
            {tool: "pwsh", command: "ok", dir: "C:\\p"}
        ]}));
        assert.ok(mix !== void 0);
        assert.deepEqual(mix.matchers.map((m) => m.command), ["ok"]);
        assert.equal(mix.dropped, 2);
    });
});

describe("computeGroupCounts（组计数=K1 精确样本实算，不可虚报）", () => {
    const row = (over: Partial<LearnedPolicy>): LearnedPolicy => ({
        id: "id",
        featureKey: "k",
        layer: 1,
        tool: "pwsh",
        commandName: "docker",
        dir: "D:\\proj",
        sampleCount: 0,
        allowCount: 0,
        denyCount: 0,
        active: true,
        source: "stat",
        updatedAt: 1,
        ...over
    });

    it("只聚合 layer=1 且匹配 matcher 的行", () => {
        const counts = computeGroupCounts({tool: "pwsh", command: "docker*", dir: ""}, [
            row({featureKey: "a", sampleCount: 5, allowCount: 4, denyCount: 1}),
            row({featureKey: "b", layer: 2, sampleCount: 100, allowCount: 100}),
            row({featureKey: "c", commandName: "curl", sampleCount: 7, allowCount: 7})
        ]);
        assert.deepEqual(counts, {sampleCount: 5, allowCount: 4, denyCount: 1});
    });
});

describe("resolveTidyModel（模型路由：auto=跟随当前模型）", () => {
    it("auto 交给默认模型，推理等级不叠加", () => {
        const fallback = {provider: "p", model: "m"};
        assert.equal(resolveTidyModel("auto", "default", fallback), fallback);
        assert.equal(resolveTidyModel("auto", "high", fallback), fallback);
    });

    it("provider::model 解析，推理等级默认省略", () => {
        assert.deepEqual(resolveTidyModel("prov::model-x", "default", void 0), {provider: "prov", model: "model-x"});
        assert.deepEqual(resolveTidyModel("prov::model-x", "high", void 0), {provider: "prov", model: "model-x", reasoningEffortId: "high"});
    });

    it("畸形配置解析失败（不猜模型）", () => {
        assert.equal(resolveTidyModel("no-double-colon", "default", void 0), void 0);
        assert.equal(resolveTidyModel("::m", "default", void 0), void 0);
        assert.equal(resolveTidyModel("p::", "default", void 0), void 0);
    });
});

describe("commandNameOf（历史行的命令名回落：不可知即空串）", () => {
    it("取首词并小写", () => {
        assert.equal(commandNameOf("Docker Run -v x"), "docker");
        assert.equal(commandNameOf(""), "");
    });

    it("T45：脚本碎片不当命令名（变量/调用运算符/类型转换/赋值/关键字）", () => {
        assert.equal(commandNameOf("$javap -p -c 'x'"), "");
        assert.equal(commandNameOf("& 'C:\\Programs\\Git\\bin\\sh.exe' -x y"), "");
        assert.equal(commandNameOf("[xml]$s = Get-Content x"), "");
        assert.equal(commandNameOf("$env:MYSQL_PWD='hello123!'; mysql -u"), "");
        assert.equal(commandNameOf("$root='c:\\code'; Get-ChildItem"), "");
        assert.equal(commandNameOf("if (Test-Path x) { y }"), "");
        assert.equal(commandNameOf("foreach ($f in $files) { }"), "");
    });
});

describe("looksLikeDir（T45：扫描器误报的模式串不进 prompt）", () => {
    it("绝对路径与家目录写法算目录", () => {
        assert.equal(looksLikeDir("C:\\Code"), true);
        assert.equal(looksLikeDir("C:/Code"), true);
        assert.equal(looksLikeDir("/c/Users/Devil/Downloads"), true);
        assert.equal(looksLikeDir("\\\\server\\share"), true);
        assert.equal(looksLikeDir("~/proj"), true);
    });

    it("模式串/命令片段/相对路径不算目录", () => {
        assert.equal(looksLikeDir(""), false);
        assert.equal(looksLikeDir("*"), false);
        assert.equal(looksLikeDir("\\target\\"), false);
        assert.equal(looksLikeDir("/fire/|\"/law/|fire/api/v1|law/api/v1"), false);
        assert.equal(looksLikeDir("/"), false);
        assert.equal(looksLikeDir("C:\\"), false);
        assert.equal(looksLikeDir("C:\\Code\\*"), false);
        assert.equal(looksLikeDir("relative\\path"), false);
    });
});

/** 最小假库：只实现整理流程用到的面（其余沿用不可用 stub 的空实现）。 */
const fakeDb = (
    events: readonly ApprovalEvent[],
    over: Partial<LearnDb> = {},
    initialTombstones: readonly LlmGroupRuleTombstone[] = []
): LearnDb => {
    const rules: LlmGroupRule[] = [];
    const tombstones: LlmGroupRuleTombstone[] = [...initialTombstones];
    return {
        ...unavailableDb(""),
        available: true,
        detail: "",
        searchApprovals: () => [...events],
        policies: () => [k1Row()],
        groupRules: () => [...rules],
        writeGroupRule: (rule) => {
            const index = rules.findIndex((item) => item.id === rule.id);
            if (index < 0) rules.push(rule);
            else rules[index] = rule;
        },
        removeGroupRule: (id) => {
            const index = rules.findIndex((rule) => rule.id === id);
            if (index < 0) return false;
            rules.splice(index, 1);
            return true;
        },
        groupRuleTombstones: () => [...tombstones],
        suppressGroupRule: (id) => {
            const index = rules.findIndex((rule) => rule.id === id);
            if (index < 0) return false;
            const [removed] = rules.splice(index, 1);
            tombstones.push({id: `tomb-${id}`, matcher: removed.matcher, deletedAt: 1});
            return true;
        },
        unsuppressGroupRule: (id) => {
            const index = tombstones.findIndex((tombstone) => tombstone.id === id);
            if (index < 0) return void 0;
            const [removed] = tombstones.splice(index, 1);
            return removed.matcher;
        },
        recordTidyRun: () => {
        },
        ...over
    };
};

/** 一条 K1 精确样本行（组计数实算的来源；零样本组会被丢弃）。 */
const k1Row = (over: Partial<LearnedPolicy> = {}): LearnedPolicy => ({
    id: "p1",
    featureKey: "bash|cat|/etc",
    layer: 1,
    tool: "bash",
    commandName: "cat",
    dir: "/etc",
    sampleCount: 5,
    allowCount: 5,
    denyCount: 0,
    active: true,
    source: "stat",
    updatedAt: 1,
    ...over
});

const sampleEvent = (verdict: string): ApprovalEvent => ({
    id: "id",
    at: Date.now(),
    tool: "bash",
    command: "cat /etc/hosts",
    commandName: "cat",
    dir: "/etc",
    reason: "outside",
    targets: "/etc/hosts",
    sensitive: false,
    verdict,
    channel: "card",
    ms: 10,
    sessionId: "s1",
    envSnapshot: JSON.stringify({ruleset: SCANNER_RULESET})
});

describe("createLlmTidyService（T43：库句柄在用时取当前值 + 等就绪）", () => {
    const options = {assist: () => true, model: () => "p::m", reasoningEffort: () => "default"};

    it("装配时库还是不可用快照，就绪后照常整理（不再恒定 db unavailable）", async () => {
        const readyDb = fakeDb([sampleEvent("once")]);
        let current: LearnDb = unavailableDb("opening");
        let release: () => void = () => {
        };
        const ready = new Promise<void>((resolve) => {
            release = resolve;
        });
        const service = createLlmTidyService({
            db: () => current,
            ready,
            askModel: async () => '{"groups":[{"tool":"bash","command":"cat","dir":"/etc"}]}',
            resolveDefaultModel: () => ({provider: "p", model: "m"})
        }, options);
        const pending = service.run();
        current = readyDb;
        release();
        const summary = await pending;
        assert.equal(summary.status, "ok");
        assert.equal(summary.appliedCount, 1);
    });

    it("库确实不可用时报出具体原因", async () => {
        const service = createLlmTidyService({
            db: () => unavailableDb("migration failed: file is not a database"),
            askModel: async () => "{}",
            resolveDefaultModel: () => ({provider: "p", model: "m"})
        }, options);
        const summary = await service.run();
        assert.equal(summary.status, "failed");
        assert.match(summary.detail, /^db unavailable: migration failed/u);
    });

    it("就绪信号永不 resolve 也不挂住（上限等待后按不可用处理）", async () => {
        const service = createLlmTidyService({
            db: () => unavailableDb("still opening"),
            ready: new Promise<void>(() => {
            }),
            readyWaitMs: 5,
            askModel: async () => "{}",
            resolveDefaultModel: () => ({provider: "p", model: "m"})
        }, options);
        const summary = await service.run();
        assert.equal(summary.status, "failed");
        assert.match(summary.detail, /^db unavailable: still opening$/u);
    });

    it("开关关闭时仍先报 skipped（不需要碰库）", async () => {
        const service = createLlmTidyService({
            db: () => unavailableDb("never opened"),
            askModel: async () => "{}",
            resolveDefaultModel: () => ({provider: "p", model: "m"})
        }, {...options, assist: () => false});
        const summary = await service.run();
        assert.equal(summary.status, "skipped");
    });
});

describe("T57：用户删除的组规则——屏蔽与恢复", () => {
    const suppressedMatcher = {tool: "bash", command: "cat", dir: "/etc"};
    const options = {assist: () => true, model: () => "p::m", reasoningEffort: () => "default"};

    it("conflictsWithSuppressedGroup：相同 matcher 或共享 K1 样本的重组都算冲突", () => {
        // 相同 matcher：即使当前没有样本也算冲突。
        assert.equal(conflictsWithSuppressedGroup(suppressedMatcher, [suppressedMatcher], []), true);
        // 共享一条 K1 样本：新组是被删组目录的窄化 + 命令前缀宽化（同一意图的重组）。
        const sample = k1Row({dir: "/etc/ssl/private"});
        const blocked = {tool: "bash", command: "cat", dir: "/etc*"};
        const regrouped = {tool: "bash", command: "cat*", dir: "/etc/ssl*"};
        assert.equal(conflictsWithSuppressedGroup(regrouped, [blocked], [sample]), true);
        // 没有共享样本：不同目录类目不算同一意图。
        assert.equal(conflictsWithSuppressedGroup({tool: "bash", command: "cat", dir: "/home/*"}, [blocked], [sample]), false);
        // 非 layer=1 的派生行不参与交集判定。
        assert.equal(conflictsWithSuppressedGroup(regrouped, [blocked], [{...sample, layer: 2}]), false);
        // 空屏蔽列表：never conflicts。
        assert.equal(conflictsWithSuppressedGroup(regrouped, [], [sample]), false);
    });

    it("buildTidyPrompt：把已删除组列入禁止清单，且最多 50 条", () => {
        const sample = {tool: "bash", commandName: "cat", dir: "/etc", verdict: "once"};
        assert.equal(buildTidyPrompt([sample]).system.includes("用户已明确删除下列组规则"), false);
        const blocked = buildTidyPrompt([sample], [suppressedMatcher]);
        assert.ok(blocked.system.includes("用户已明确删除下列组规则"));
        assert.ok(blocked.system.includes("- bash | cat | /etc"));
        const many = buildTidyPrompt([], Array.from({length: 51}, (_, index) => ({tool: "bash", command: "cat", dir: `/etc/${index}`})));
        assert.equal(many.system.split("\n").filter((line) => line.startsWith("- ")).length, 50);
    });

    it("restoreSuppressedGroup：有样本时解除屏蔽并按实算计数重建", () => {
        const db = fakeDb([], {}, [{id: "tomb-1", matcher: suppressedMatcher, deletedAt: 1}]);
        assert.deepEqual(restoreSuppressedGroup(db, "tomb-1"), {restored: true, rebuilt: true});
        assert.equal(db.groupRuleTombstones().length, 0);
        const rules = db.groupRules();
        assert.equal(rules.length, 1);
        assert.deepEqual(rules[0].matcher, suppressedMatcher);
        assert.equal(rules[0].sampleCount, 5);
        assert.equal(rules[0].allowCount, 5);
        assert.equal(rules[0].denyCount, 0);
    });

    it("restoreSuppressedGroup：无样本只解除屏蔽；不存在 id 不改数据；已有同 matcher 行不重复插入", () => {
        const noSamples = fakeDb([], {policies: () => []}, [{id: "tomb-1", matcher: suppressedMatcher, deletedAt: 1}]);
        assert.deepEqual(restoreSuppressedGroup(noSamples, "tomb-1"), {restored: true, rebuilt: false});
        assert.equal(noSamples.groupRuleTombstones().length, 0);
        assert.equal(noSamples.groupRules().length, 0);

        const missing = fakeDb([], {}, [{id: "tomb-1", matcher: suppressedMatcher, deletedAt: 1}]);
        assert.deepEqual(restoreSuppressedGroup(missing, "nope"), {restored: false, rebuilt: false});
        assert.equal(missing.groupRuleTombstones().length, 1);

        const existing = fakeDb([], {}, [{id: "tomb-1", matcher: suppressedMatcher, deletedAt: 1}]);
        existing.writeGroupRule({id: "existing", matcher: suppressedMatcher, sampleCount: 1, allowCount: 1, denyCount: 0, active: true, updatedAt: 1});
        assert.deepEqual(restoreSuppressedGroup(existing, "tomb-1"), {restored: true, rebuilt: true});
        assert.equal(existing.groupRules().length, 1);
        assert.equal(existing.groupRules()[0].id, "existing");
        assert.equal(existing.groupRules()[0].sampleCount, 1);
    });

    it("整理时命中屏蔽组：不落库、不改写屏蔽记录，detail 报告 suppressed", async () => {
        const db = fakeDb([sampleEvent("once")], {}, [{id: "tomb-1", matcher: suppressedMatcher, deletedAt: 1}]);
        const service = createLlmTidyService({
            db: () => db,
            askModel: async () => JSON.stringify({groups: [suppressedMatcher]}),
            resolveDefaultModel: () => ({provider: "p", model: "m"})
        }, options);
        const summary = await service.run();
        assert.equal(summary.status, "failed");
        assert.equal(summary.appliedCount, 0);
        assert.match(summary.detail, /suppressed 1 groups/u);
        assert.equal(db.groupRules().length, 0);
        assert.equal(db.groupRuleTombstones().length, 1);
    });

    it("整理时未与屏蔽组重叠的新类目照常落库", async () => {
        const db = fakeDb([sampleEvent("once")], {}, [
            {id: "tomb-1", matcher: {tool: "pwsh", command: "x", dir: "D:\\other"}, deletedAt: 1}
        ]);
        const service = createLlmTidyService({
            db: () => db,
            askModel: async () => JSON.stringify({groups: [suppressedMatcher]}),
            resolveDefaultModel: () => ({provider: "p", model: "m"})
        }, options);
        const summary = await service.run();
        assert.equal(summary.status, "ok");
        assert.equal(summary.appliedCount, 1);
        assert.equal(db.groupRules().length, 1);
    });
});
