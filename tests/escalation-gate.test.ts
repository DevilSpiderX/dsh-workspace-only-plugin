/**
 * 升权跳过条件单测（T55，dsh 0.4.0-rc.2 适配）。
 *
 * 核心回归：0.4 的 PTC 外层升级会沿 `exec.parent.token` 继承到嵌套调用。
 * 内层请求「不宽于继承后有效模式」时，官方 `approveEscalation` 不再弹窗；
 * 插件若只拿会话 standing mode 比较，就会误判「官方必弹窗」而跳过三键门禁。
 */
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import type {Session} from "@deepseek-ai/dsh-session";
import {effectiveSandboxModeOf, isGuaranteedEscalationPrompt, type SandboxPolicyLike} from "../src/host/escalation-gate.ts";

const session = {id: "s", header: {id: "s", cwd: "C:\\ws"}} as unknown as Session;
const parentToken = Symbol("outer-execution");

interface RecordedRequest {
    session?: Session | undefined;
    parent?: symbol | undefined;
}

/** 模拟 `sandboxPolicy.resolve`：有父令牌时返回父级已登记的升级，否则返回 standing mode。 */
function policyOf(standing: string, inherited?: string): SandboxPolicyLike & {requests: RecordedRequest[]} {
    const requests: RecordedRequest[] = [];
    return {
        requests,
        resolve(request) {
            requests.push(request);
            return {mode: request.parent === parentToken && inherited !== void 0 ? inherited : standing};
        }
    };
}

describe("effectiveSandboxModeOf", () => {
    it("无父令牌时按 standing mode 解析，请求里不带 parent 字段", () => {
        const policy = policyOf("read-only");
        assert.equal(effectiveSandboxModeOf(policy, session), "read-only");
        assert.equal(policy.requests.length, 1);
        assert.equal(Object.hasOwn(policy.requests[0] ?? {}, "parent"), false);
        assert.equal(policy.requests[0]?.session, session);
    });

    it("0.4：把 symbol 父令牌原样交给 resolve，取父级继承后的有效模式", () => {
        const policy = policyOf("read-only", "workspace-write");
        assert.equal(effectiveSandboxModeOf(policy, session, parentToken), "workspace-write");
        assert.equal(policy.requests[0]?.parent, parentToken);
    });

    it("非 symbol 的畸形父令牌不转交，回落到 standing mode", () => {
        const policy = policyOf("read-only", "workspace-write");
        assert.equal(effectiveSandboxModeOf(policy, session, "not-a-token"), "read-only");
        assert.equal(Object.hasOwn(policy.requests[0] ?? {}, "parent"), false);
    });

    it("可缺席的 session 不放进请求对象", () => {
        const policy = policyOf("workspace-write");
        assert.equal(effectiveSandboxModeOf(policy, undefined), "workspace-write");
        assert.equal(Object.hasOwn(policy.requests[0] ?? {}, "session"), false);
    });

    it("服务缺席、解析抛错或返回未知档位时返回 undefined（fail-closed）", () => {
        assert.equal(effectiveSandboxModeOf(undefined, session), undefined);
        assert.equal(effectiveSandboxModeOf({}, session), undefined);
        assert.equal(effectiveSandboxModeOf({resolve: () => undefined}, session), undefined);
        assert.equal(effectiveSandboxModeOf({resolve: () => ({mode: "auto"})}, session), undefined);
        assert.equal(effectiveSandboxModeOf({resolve: () => { throw new Error("boom"); }}, session), undefined);
    });
});

describe("isGuaranteedEscalationPrompt（官方必弹窗才允许跳过本门禁）", () => {
    const askWorkspaceWrite = {sandbox_permissions: "workspace-write", justification: "需要写入工作区外的目录"};

    it("基线：read-only 会话请求 workspace-write 时官方会弹窗，可以跳", () => {
        assert.equal(isGuaranteedEscalationPrompt(policyOf("read-only"), session, askWorkspaceWrite), true);
    });

    it("基线：重复或更窄请求零弹窗，绝不能跳", () => {
        assert.equal(isGuaranteedEscalationPrompt(policyOf("workspace-write"), session, askWorkspaceWrite), false);
        assert.equal(isGuaranteedEscalationPrompt(policyOf("danger-full-access"), session, {sandbox_permissions: "workspace-write", justification: "x"}), false);
        assert.equal(isGuaranteedEscalationPrompt(policyOf("danger-full-access"), session, {sandbox_permissions: "danger-full-access", justification: "x"}), false);
    });

    it("严格更宽仍然会被官方询问：workspace-write 会话请求 danger-full-access", () => {
        assert.equal(isGuaranteedEscalationPrompt(policyOf("workspace-write"), session, {
            sandbox_permissions: "danger-full-access",
            justification: "需要完全访问"
        }), true);
    });

    it("0.4 回归：父级已批准 workspace-write，嵌套调用再请求 workspace-write 时官方不弹，插件不得跳", () => {
        const policy = policyOf("read-only", "workspace-write");
        assert.equal(isGuaranteedEscalationPrompt(policy, session, askWorkspaceWrite, parentToken), false);
        assert.equal(policy.requests[0]?.parent, parentToken);
    });

    it("0.4 回归：父级已批准 danger-full-access，嵌套调用请求更窄的 workspace-write 也不弹，不得跳", () => {
        const policy = policyOf("read-only", "danger-full-access");
        assert.equal(isGuaranteedEscalationPrompt(policy, session, askWorkspaceWrite, parentToken), false);
    });

    it("0.4：父令牌未被升级时按会话有效档位判定，严格更宽仍返回 true", () => {
        const policy = policyOf("read-only");
        assert.equal(isGuaranteedEscalationPrompt(policy, session, askWorkspaceWrite, parentToken), true);
        assert.equal(policy.requests[0]?.parent, parentToken);
    });

    it("0.4：继承后的有效模式为 workspace-write 时，请求 danger-full-access 仍需官方弹窗", () => {
        assert.equal(isGuaranteedEscalationPrompt(policyOf("read-only", "workspace-write"), session, {
            sandbox_permissions: "danger-full-access",
            justification: "需要完全访问"
        }, parentToken), true);
    });

    it("缺 justification／空白理由／非枚举目标一律 false", () => {
        assert.equal(isGuaranteedEscalationPrompt(policyOf("read-only"), session, {sandbox_permissions: "workspace-write"}), false);
        assert.equal(isGuaranteedEscalationPrompt(policyOf("read-only"), session, {sandbox_permissions: "workspace-write", justification: "   "}), false);
        assert.equal(isGuaranteedEscalationPrompt(policyOf("read-only"), session, {sandbox_permissions: "workspace-write", justification: 1}), false);
        assert.equal(isGuaranteedEscalationPrompt(policyOf("read-only"), session, {sandbox_permissions: "read-only", justification: "x"}), false);
        assert.equal(isGuaranteedEscalationPrompt(policyOf("read-only"), session, {sandbox_permissions: "read-write", justification: "x"}), false);
    });

    it("策略服务缺席或异常时返回 false（不确定就不跳）", () => {
        assert.equal(isGuaranteedEscalationPrompt(undefined, session, askWorkspaceWrite), false);
        assert.equal(isGuaranteedEscalationPrompt({resolve: () => { throw new Error("boom"); }}, session, askWorkspaceWrite), false);
    });
});
