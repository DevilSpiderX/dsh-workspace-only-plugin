/**
 * T49：设置页文案键与「插件用模型」区块的看守。
 *
 * 动机：把模型配置从「学习与自动整理」搬成独立区块时，最容易出的错是
 * **文案键留一半**——旧的 `learn.model` 还在字典里、新面板却用 `pluginModel.*`，
 * 于是出现两个"看起来都像模型配置"的键，后续维护者会不知道改哪一个。
 * 另外 `zh` 是键集真源（`WorkspaceOnlyDictionary`），运行期再兜一次
 * en/zh 键集一致，避免类型被 `as` 绕过后静默漂移。
 */
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {en, zh} from "../src/client/locales.ts";

const PLUGIN_MODEL_KEYS = [
    "pluginModel.title",
    "pluginModel.desc",
    "pluginModel.model",
    "pluginModel.modelAuto",
    "pluginModel.effort",
    "pluginModel.effortDefault"
] as const;

describe("T49：插件用模型的文案键", () => {
    it("zh 含全部 pluginModel.* 键", () => {
        for (const key of PLUGIN_MODEL_KEYS) {
            assert.ok(Object.hasOwn(zh, key), `zh is missing ${key}`);
            assert.ok((zh as Record<string, string>)[key].length > 0, `zh.${key} is empty`);
        }
    });

    it("en 含全部 pluginModel.* 键", () => {
        for (const key of PLUGIN_MODEL_KEYS) {
            assert.ok(Object.hasOwn(en, key), `en is missing ${key}`);
            assert.ok((en as Record<string, string>)[key].length > 0, `en.${key} is empty`);
        }
    });

    it("旧的 learn.model / learn.effort 键已移除（模型配置只剩一处真相）", () => {
        for (const key of ["learn.model", "learn.effort", "learn.modelAuto", "learn.effortDefault"]) {
            assert.equal(Object.hasOwn(zh, key), false, `zh still has ${key}`);
            assert.equal(Object.hasOwn(en, key), false, `en still has ${key}`);
        }
    });

    it("en 与 zh 的键集完全一致", () => {
        assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
    });

    it("标题与说明明确「插件用模型」与「插件级通用」语义", () => {
        assert.equal(zh["pluginModel.title"], "插件用模型");
        assert.equal(en["pluginModel.title"], "Plugin model");
        // 说明必须点出"所有需要大模型的功能都用这一份"，否则读者会以为只影响整理。
        assert.match(zh["pluginModel.desc"], /所有/u);
        assert.match(zh["pluginModel.desc"], /二次复核/u);
        assert.match(en["pluginModel.desc"], /single model configuration/u);
    });

    it("二次复核与隐私文案改说「插件用模型」，不再出现「整理用模型」", () => {
        for (const [dict, key, forbidden] of [
            [zh, "learn.secondOpinionDesc", "整理用模型"],
            [en, "learn.secondOpinionDesc", "tidy model"],
            [zh, "learn.privacy", "整理用模型"],
            [en, "learn.privacy", "the selected model"]
        ] as const) {
            const text = (dict as Record<string, string>)[key];
            assert.equal(text.includes(forbidden), false, `${key} still says ${forbidden}`);
        }
        assert.match(zh["learn.secondOpinionDesc"], /插件用模型/u);
        assert.match(en["learn.secondOpinionDesc"], /Plugin model/u);
    });

    it("学习面板留了指向独立区块的指引（模型没「消失」）", () => {
        assert.match(zh["learn.machineHint"], /插件用模型/u);
        assert.match(en["learn.machineHint"], /Plugin model/u);
    });
});
