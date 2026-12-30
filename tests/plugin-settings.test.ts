/**
 * T56：插件详情页「设置」槽位的 bundle 归属判定单测。
 *
 * `plugins.bundle.settings` 是面向所有 bundle 的 list 槽位，宿主不会按注册者
 * 过滤；如果 predicate 宽松到把别的插件页也认成本插件，设置页会误显示到
 * 其他插件详情页。所以这里覆盖正常与畸形 subject 的 fail-closed 边界。
 */
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {isOwnPluginBundleSubject, WORKSPACE_ONLY_PACKAGE} from "../src/client/plugin-settings.ts";

describe("isOwnPluginBundleSubject（T56）", () => {
    it("包名常量与插件 package 名一致", () => {
        assert.equal(WORKSPACE_ONLY_PACKAGE, "dsh-workspace-only-plugin");
    });

    it("本插件的 bundle subject 返回 true", () => {
        assert.equal(isOwnPluginBundleSubject({
            kind: "bundle",
            pkg: {name: "dsh-workspace-only-plugin", enabled: true, rows: []}
        }), true);
    });

    it("其他 bundle、row、item subject 一律 false", () => {
        assert.equal(isOwnPluginBundleSubject({kind: "bundle", pkg: {name: "other-plugin"}}), false);
        assert.equal(isOwnPluginBundleSubject({kind: "row", pkg: {name: "dsh-workspace-only-plugin"}, row: {rowId: "workspace-only"}}), false);
        assert.equal(isOwnPluginBundleSubject({kind: "item", id: "workspace-only"}), false);
    });

    it("缺字段、错误类型、null 与畸形对象安全返回 false", () => {
        for (const subject of [
            undefined,
            null,
            "bundle",
            1,
            [],
            {},
            {kind: "bundle"},
            {kind: "bundle", pkg: null},
            {kind: "bundle", pkg: "dsh-workspace-only-plugin"},
            {kind: "bundle", pkg: {}},
            {kind: "bundle", pkg: {name: 1}},
            {kind: "BUNDLE", pkg: {name: "dsh-workspace-only-plugin"}}
        ]) {
            assert.equal(isOwnPluginBundleSubject(subject), false, JSON.stringify(subject));
        }
    });

    it("enabled 不影响归属（是否显示由插件激活状态决定）", () => {
        assert.equal(isOwnPluginBundleSubject({kind: "bundle", pkg: {name: WORKSPACE_ONLY_PACKAGE, enabled: false}}), true);
    });
});
