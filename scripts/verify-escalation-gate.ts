/**
 * 升权跳过条件契约验证（T55，dsh 0.4.0-rc.2 适配）。直测
 * `src/host/escalation-gate.ts`，不需要本机安装 dsh：
 *
 *   node scripts/verify-escalation-gate.ts
 *
 * 各方言矩阵：0.3（无父令牌）行为不变；0.4 的 PTC 父级升权继承必须按
 * `sandboxPolicy.resolve({session, parent})` 得到的**有效模式**判定。另加
 * 源码看守钉住调用点确实把 `exec.parent?.token` 传进来（纯函数改对但
 * 调用点漏传仍是同一个漏）。
 */
import {readFileSync} from "node:fs";
import type {Session} from "@deepseek-ai/dsh-session";
import {effectiveSandboxModeOf, isGuaranteedEscalationPrompt, type SandboxPolicyLike} from "../src/host/escalation-gate.ts";

const session = {id: "s", header: {id: "s", cwd: "C:\\ws"}} as unknown as Session;
const parentToken = Symbol("verify-outer-execution");

function policyOf(standing: string, inherited?: string): SandboxPolicyLike & {parentSeen?: symbol | undefined} {
    const policy: SandboxPolicyLike & {parentSeen?: symbol | undefined} = {
        resolve(request) {
            policy.parentSeen = request.parent;
            return {mode: request.parent === parentToken && inherited !== void 0 ? inherited : standing};
        }
    };
    return policy;
}

interface Case {
    readonly name: string;
    readonly standing: string;
    readonly inherited?: string;
    readonly parent?: symbol;
    readonly args: Record<string, unknown>;
    readonly expected: boolean;
    readonly expectParentForwarded?: boolean;
}

const cases: readonly Case[] = [
    // --- 0.3：没有 exec.parent，行为必须与旧版一致 ---
    {name: "0.3 read-only: workspace-write 官方会弹窗", standing: "read-only", args: {sandbox_permissions: "workspace-write", justification: "需要"}, expected: true},
    {name: "0.3 workspace-write: 重复 workspace-write 不弹窗", standing: "workspace-write", args: {sandbox_permissions: "workspace-write", justification: "需要"}, expected: false},
    {name: "0.3 workspace-write: danger-full-access 官方会弹窗", standing: "workspace-write", args: {sandbox_permissions: "danger-full-access", justification: "需要"}, expected: true},
    // --- 0.4：父级升权继承 ---
    {name: "0.4 继承 workspace-write 后重复请求 workspace-write 不弹窗（不得跳）", standing: "read-only", inherited: "workspace-write", parent: parentToken, args: {sandbox_permissions: "workspace-write", justification: "需要"}, expected: false, expectParentForwarded: true},
    {name: "0.4 继承 danger-full-access 后请求更窄的 workspace-write 不弹窗（不得跳）", standing: "read-only", inherited: "danger-full-access", parent: parentToken, args: {sandbox_permissions: "workspace-write", justification: "需要"}, expected: false, expectParentForwarded: true},
    {name: "0.4 父令牌未升级时按 standing 判定，仍然严格更宽", standing: "read-only", parent: parentToken, args: {sandbox_permissions: "workspace-write", justification: "需要"}, expected: true, expectParentForwarded: true},
    {name: "0.4 继承 workspace-write 后请求 danger-full-access 仍需官方弹窗", standing: "read-only", inherited: "workspace-write", parent: parentToken, args: {sandbox_permissions: "danger-full-access", justification: "需要"}, expected: true, expectParentForwarded: true},
    {name: "0.4 继承 danger-full-access 后重复 danger-full-access 不弹窗（不得跳）", standing: "read-only", inherited: "danger-full-access", parent: parentToken, args: {sandbox_permissions: "danger-full-access", justification: "需要"}, expected: false, expectParentForwarded: true},
    // --- fail-closed ---
    {name: "缺 justification", standing: "read-only", args: {sandbox_permissions: "workspace-write"}, expected: false},
    {name: "空白 justification", standing: "read-only", args: {sandbox_permissions: "workspace-write", justification: "  "}, expected: false},
    {name: "目标不在闭合枚举", standing: "read-only", args: {sandbox_permissions: "read-only", justification: "需要"}, expected: false},
    {name: "未知沙箱档位", standing: "auto", args: {sandbox_permissions: "workspace-write", justification: "需要"}, expected: false}
];

let total = 0;
let pass = 0;
function check(name: string, ok: boolean, detail?: string): void {
    total += 1;
    if (ok) {
        pass += 1;
        console.log(`PASS  ${name}`);
    } else {
        console.log(`FAIL  ${name}${detail === undefined ? "" : ` — ${detail}`}`);
    }
}

for (const item of cases) {
    const policy = policyOf(item.standing, item.inherited);
    const got = isGuaranteedEscalationPrompt(policy, session, item.args, item.parent);
    const parentOk = item.expectParentForwarded === undefined || (policy.parentSeen === item.parent);
    check(item.name, got === item.expected && parentOk, `expected=${String(item.expected)} got=${String(got)} parentForwarded=${String(policy.parentSeen !== undefined)}`);
}

{
    const policy = policyOf("read-only", "workspace-write");
    check("effectiveSandboxModeOf 取父级继承后的模式", effectiveSandboxModeOf(policy, session, parentToken) === "workspace-write");
    const malformed = policyOf("read-only", "workspace-write");
    check("effectiveSandboxModeOf 忽略非 symbol 父令牌", effectiveSandboxModeOf(malformed, session, "bad-token") === "read-only" && malformed.parentSeen === undefined);
    check("effectiveSandboxModeOf 服务缺席时 undefined", effectiveSandboxModeOf(undefined, session) === undefined);
    check("effectiveSandboxModeOf 异常时 undefined", effectiveSandboxModeOf({resolve: () => { throw new Error("boom"); }}, session) === undefined);
}

// 源码看守：纯函数修对但调用点漏传 token，回归仍会发生。
const hostIndex = readFileSync(new URL("../src/host/index.ts", import.meta.url), "utf8");
const augment = readFileSync(new URL("../src/host/dsh-augment.d.ts", import.meta.url), "utf8");
check("调用点把 exec.parent?.token 传入升权跳过判定", /isGuaranteedEscalationPrompt\([^\n]*exec\.parent\?\.token/u.test(hostIndex));
check("PreExecuteCall 声明了 0.4 的 parent 执行引用", /parent\?:\s*\{readonly token\?: unknown\}/u.test(augment));
check("旧 standingModeOf 判定已移除（避免悄悄回退到只看会话档位）", !hostIndex.includes("standingModeOf"));

console.log(`${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;
