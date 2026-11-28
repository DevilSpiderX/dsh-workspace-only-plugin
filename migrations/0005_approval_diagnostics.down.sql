-- Migration: 0005_approval_diagnostics
-- DOWN: 撤销 T47 的 12 个诊断列与两条索引，approval_events 回到 0004 之后的形态
--（13 列：id/at/tool/command/command_name/dir/reason/targets/sensitive/verdict/
-- channel/ms/session_id）。已写入的诊断数据随列一起丢弃——它们只是审计副本，
-- 判决本身（verdict/channel/ms）仍在。
-- 注意：splitter 不支持块注释，迁移文件只写 `--` 行注释。
DROP INDEX IF EXISTS idx_approval_shape;
DROP INDEX IF EXISTS idx_approval_rule;
ALTER TABLE approval_events DROP COLUMN token;
ALTER TABLE approval_events DROP COLUMN shape_sig;
ALTER TABLE approval_events DROP COLUMN hit_reason;
ALTER TABLE approval_events DROP COLUMN hit_rule;
ALTER TABLE approval_events DROP COLUMN scan_source;
ALTER TABLE approval_events DROP COLUMN gate_layers;
ALTER TABLE approval_events DROP COLUMN tool_args;
ALTER TABLE approval_events DROP COLUMN root;
ALTER TABLE approval_events DROP COLUMN dialect;
ALTER TABLE approval_events DROP COLUMN env_snapshot;
ALTER TABLE approval_events DROP COLUMN deny_cause;
ALTER TABLE approval_events DROP COLUMN code;
