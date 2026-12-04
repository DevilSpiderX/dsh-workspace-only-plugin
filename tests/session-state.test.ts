/**
 * session-state 单点测试：档位的作用域是**血缘根**（主代理 + 全部子代理共用一个值），
 * 不是单个会话 id。
 *
 * 背景（本次修正）：旧语义是「子代理首次解析时继承父档位并定格，之后父子各自独立」，
 * 导致在主代理窗口改档位时子代理不跟随（反之亦然）。新语义下 `liveScope` 以血缘根
 * 为键、档位记录只写血缘根会话的日志，因此任一窗口修改即刻对整个血缘生效。
 *
 * 这里用最小的假 Session 形状直测纯逻辑：`appendPluginRecord` 不可用（不依赖宿主
 * 包），`recordEvent` 内部已 catch，所以写入侧只验证「不抛、且返回生效值」；
 * 读取侧用 `snapshotEvents()` 回放的假记录验证持久值来源。
 */
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import type {Session} from "@deepseek-ai/dsh-session";
import type {ResolveParent} from "../src/host/session-state.ts";
import {ensureScopePersisted, normalizeScope, rootSessionIdOf, SCOPE, scopeKeyOf, sessionScope, setSessionScope} from "../src/host/session-state.ts";

/** 一条可回放的 `plugin:workspace-only/bypass` 记录（与 `pluginRecordOf` 的读取形状一致）。 */
function bypassRecord(data: unknown): unknown {
    return {type: "plugin:workspace-only/bypass", seq: 1, time: 0, data, ignorable: true};
}

/** 假 Session：只有插件用到的那几个面（id / header.parentSession / snapshotEvents）。 */
function fakeSession(id: string, parentSession?: string, records: unknown[] = []): Session {
    return {
        id,
        header: parentSession === void 0 ? {id, cwd: "C:\\ws"} : {id, cwd: "C:\\ws", parentSession},
        snapshotEvents: () => records
    } as unknown as Session;
}

/** 用一张 id → 假 Session 的表构造解析器（模拟宿主 `sessions.get`）。 */
function resolverOf(sessions: Record<string, Session>): ResolveParent {
    return (id: string) => sessions[id];
}

describe("normalizeScope（未知输入回最严档）", () => {
    it("三档直通，其余一律 workspace", () => {
        assert.equal(normalizeScope("workspace"), SCOPE.workspace);
        assert.equal(normalizeScope("outside-read"), SCOPE.outsideRead);
        assert.equal(normalizeScope("outside-write"), SCOPE.outsideWrite);
        assert.equal(normalizeScope("bogus"), SCOPE.workspace);
        assert.equal(normalizeScope(undefined), SCOPE.workspace);
        assert.equal(normalizeScope(1), SCOPE.workspace);
    });
});

describe("scopeKeyOf / rootSessionIdOf（作用域 = 血缘根）", () => {
    it("主代理的键是自身 id，子代理与孙代理都归到主代理", () => {
        const root = fakeSession("root");
        const child = fakeSession("child", "root");
        const grandchild = fakeSession("grandchild", "child");
        const resolveParent = resolverOf({root, child, grandchild});
        assert.equal(scopeKeyOf(root, resolveParent), "root");
        assert.equal(scopeKeyOf(child, resolveParent), "root");
        assert.equal(scopeKeyOf(grandchild, resolveParent), "root");
    });

    it("父不可解析时停在最后成功节点（收紧方向，绝不冒认别的会话）", () => {
        const orphan = fakeSession("orphan", "missing");
        assert.equal(scopeKeyOf(orphan, resolverOf({})), "orphan");
        assert.equal(rootSessionIdOf(orphan, resolverOf({})), "orphan");
    });

    it("成环血缘停在最后解析成功的节点（不无限递归）", () => {
        const a = fakeSession("a", "b");
        const b = fakeSession("b", "a");
        const resolveParent = resolverOf({a, b});
        assert.equal(rootSessionIdOf(a, resolveParent), "b");
        assert.equal(scopeKeyOf(b, resolveParent), "a");
    });

    it("裸会话 id 视为已归一的键", () => {
        assert.equal(scopeKeyOf("root", resolverOf({})), "root");
        assert.equal(scopeKeyOf(undefined), undefined);
    });
});

describe("档位在血缘内共享（需求 1/2 的核心）", () => {
    it("在主代理改档位 → 子代理立即读到同一档位", () => {
        const root = fakeSession("s-root");
        const child = fakeSession("s-child", "s-root");
        const resolveParent = resolverOf({ "s-root": root, "s-child": child });
        setSessionScope(root, SCOPE.outsideWrite, resolveParent);
        assert.equal(sessionScope(root, resolveParent), SCOPE.outsideWrite);
        assert.equal(sessionScope(child, resolveParent), SCOPE.outsideWrite);
    });

    it("在子代理改档位 → 主代理与兄弟子代理立即读到同一档位", () => {
        const root = fakeSession("t-root");
        const childA = fakeSession("t-a", "t-root");
        const childB = fakeSession("t-b", "t-root");
        const resolveParent = resolverOf({"t-root": root, "t-a": childA, "t-b": childB});
        setSessionScope(childA, SCOPE.outsideRead, resolveParent);
        assert.equal(sessionScope(root, resolveParent), SCOPE.outsideRead);
        assert.equal(sessionScope(childB, resolveParent), SCOPE.outsideRead);
        assert.equal(sessionScope(childA, resolveParent), SCOPE.outsideRead);
    });

    it("不同主会话（两个血缘）互不影响", () => {
        const rootA = fakeSession("u-a");
        const rootB = fakeSession("u-b");
        const resolveParent = resolverOf({"u-a": rootA, "u-b": rootB});
        setSessionScope(rootA, SCOPE.outsideWrite, resolveParent);
        assert.equal(sessionScope(rootA, resolveParent), SCOPE.outsideWrite);
        assert.equal(sessionScope(rootB, resolveParent), SCOPE.workspace);
    });

    it("未知档位输入回最严档（fail-closed）", () => {
        const root = fakeSession("v-root");
        setSessionScope(root, "totally-bogus", resolverOf({}));
        assert.equal(sessionScope(root, resolverOf({})), SCOPE.workspace);
    });
});

describe("持久值来源（只认血缘根的记录）", () => {
    it("血缘根日志里的档位记录被子代理读到（重启后仍一致）", () => {
        const root = fakeSession("w-root", void 0, [bypassRecord({scope: SCOPE.outsideRead})]);
        const child = fakeSession("w-child", "w-root");
        const resolveParent = resolverOf({"w-root": root, "w-child": child});
        assert.equal(sessionScope(child, resolveParent), SCOPE.outsideRead);
        assert.equal(sessionScope(root, resolveParent), SCOPE.outsideRead);
    });

    it("子会话日志里遗留的旧定格记录不再参与读值（以根为准 = 收紧）", () => {
        // 旧语义会把 `{scope: outside-write, inherited: true}` 钉在子会话日志上；
        // 根没有记录 → 整个血缘回最严档，而不是沿用子会话曾被放宽的值。
        const root = fakeSession("x-root");
        const child = fakeSession("x-child", "x-root", [bypassRecord({scope: SCOPE.outsideWrite, inherited: true})]);
        const resolveParent = resolverOf({"x-root": root, "x-child": child});
        assert.equal(sessionScope(child, resolveParent), SCOPE.workspace);
    });

    it("旧版 `{enabled: true}` 旁路形态仍兼容为完全放开", () => {
        const root = fakeSession("y-root", void 0, [bypassRecord({enabled: true})]);
        assert.equal(sessionScope(root, resolverOf({})), SCOPE.outsideWrite);
    });
});

describe("写入/补写（记录只落在血缘根）", () => {
    it("setSessionScope 返回生效档位，且裸 id 路径不抛", () => {
        assert.equal(setSessionScope("z-bare", SCOPE.outsideRead), SCOPE.outsideRead);
        assert.equal(sessionScope("z-bare"), SCOPE.outsideRead);
    });

    it("ensureScopePersisted 对子会话不抛（根解析得到时写根、解析不到时静默）", () => {
        const root = fakeSession("e-root");
        const child = fakeSession("e-child", "e-root");
        const resolveParent = resolverOf({"e-root": root, "e-child": child});
        setSessionScope(root, SCOPE.outsideWrite, resolveParent);
        assert.doesNotThrow(() => ensureScopePersisted(child, resolveParent));
        // 根不可解析的孤立子会话：只写实时值，补写失败必须静默（不影响门禁）。
        const orphan = fakeSession("e-orphan", "e-missing");
        setSessionScope(orphan, SCOPE.outsideRead, resolverOf({}));
        assert.doesNotThrow(() => ensureScopePersisted(orphan, resolverOf({})));
        assert.equal(sessionScope(orphan, resolverOf({})), SCOPE.outsideRead);
    });
});
