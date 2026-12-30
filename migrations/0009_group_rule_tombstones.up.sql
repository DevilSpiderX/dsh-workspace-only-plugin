-- Migration: 0009_group_rule_tombstones
-- UP: T57 —— 用户主动删除的 LLM 组规则永久屏蔽记录。
-- 动机：设置页删除组规则此前是物理删除，不留痕迹；下一轮整理模型再次产出
-- 同一 matcher 时会被当作新组重新写入。现在用户主动删除时把 matcher 记到本表，
-- 整理侧据此跳过相同或共享真实 K1 样本的组；系统自动清理的僵尸组不写本表，
-- 将来仍可被重新归纳。按 matcher 文本唯一（JSON 规范化键）。
-- id 主键一律 uuidv7（AGENTS.md 数据库约定）；只写 `--` 行注释（splitter 不认块注释）。
CREATE TABLE IF NOT EXISTS llm_group_rule_tombstones (
    id TEXT PRIMARY KEY,
    matcher TEXT NOT NULL UNIQUE,
    deleted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_llm_group_rule_tombstones_deleted ON llm_group_rule_tombstones(deleted_at);
