-- Migration: 0007_reset_derived_learning
-- UP: T53 路径误判修复后作废旧扫描器归纳出的派生学习数据。
-- 只清派生表（形态豁免/意图策略/LLM 组规则）；审批/命中/整理审计全部保留。
-- 新规则集 t48 之后重新积累样本；旧 ruleset 的事件不进入 LLM 整理。
DELETE FROM learned_exemptions;
DELETE FROM learned_policies;
DELETE FROM llm_group_rules;
