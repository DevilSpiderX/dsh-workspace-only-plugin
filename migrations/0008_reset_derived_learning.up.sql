-- Migration: 0008_reset_derived_learning
-- UP: T54 修复内嵌路径尾随空白误判后作废旧规则集 t48 归纳出的派生学习数据。
-- 只清派生表（形态豁免/意图策略/LLM 组规则）；审批/命中/整理审计全部保留。
-- 新规则集 t49 之后重新积累样本；旧 ruleset 的事件不进入 LLM 整理。
DELETE FROM learned_exemptions;
DELETE FROM learned_policies;
DELETE FROM llm_group_rules;
