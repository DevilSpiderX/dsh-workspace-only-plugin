-- Migration: 0005_approval_diagnostics
-- UP: T47 —— approval_events 补齐"一行自证"所需的判定诊断列。
-- 动机：T46 修 /c 误判时，只能靠复现 + 猜；生产记录里没有形态签名、没有命中
-- 分支、没有判定基准（会话 cwd）、没有解析数据源（语法树/词法回落）、没有当时的
-- 环境与版本。补齐后，任何一条新记录都能在**没有会话日志、不 join 其他表、不重跑**
-- 的前提下回答：输入是什么、命中哪条规则哪个分支、为什么弹窗、期望判定是什么。
-- 只加列、全部可空：老行为 NULL 是合法历史（不做数据回填，符合仓库"破坏性/结构性
-- 变更直接写在迁移里、不做数据迁移"的约定）。
-- 注意：splitter 不支持块注释，迁移文件只写 `--` 行注释。
ALTER TABLE approval_events ADD COLUMN token TEXT;
ALTER TABLE approval_events ADD COLUMN shape_sig TEXT;
ALTER TABLE approval_events ADD COLUMN hit_reason TEXT;
ALTER TABLE approval_events ADD COLUMN hit_rule TEXT;
ALTER TABLE approval_events ADD COLUMN scan_source TEXT;
ALTER TABLE approval_events ADD COLUMN gate_layers TEXT;
ALTER TABLE approval_events ADD COLUMN tool_args TEXT;
ALTER TABLE approval_events ADD COLUMN root TEXT;
ALTER TABLE approval_events ADD COLUMN dialect TEXT;
ALTER TABLE approval_events ADD COLUMN env_snapshot TEXT;
ALTER TABLE approval_events ADD COLUMN deny_cause TEXT;
ALTER TABLE approval_events ADD COLUMN code TEXT;
CREATE INDEX IF NOT EXISTS idx_approval_rule ON approval_events(hit_rule, at);
CREATE INDEX IF NOT EXISTS idx_approval_shape ON approval_events(shape_sig, at);
