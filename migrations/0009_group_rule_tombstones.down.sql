-- Migration: 0009_group_rule_tombstones
-- DOWN: 回滚只删除屏蔽表；已删除组规则原本就没有持久记录，无法恢复。
DROP TABLE IF EXISTS llm_group_rule_tombstones;
