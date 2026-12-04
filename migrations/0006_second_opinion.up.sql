-- Migration: 0006_second_opinion
-- UP: T48 —— 超时拒绝后的大模型二次审批审计表（second_opinion_events）。
-- 动机：三键审批因**超时**（deny_cause=timeout）被拒后，允许 agent 调用
-- workspace_only_second_opinion 请求「整理用模型」复核一次。误判必须能事后定位，
-- 因此每次调用都要留一行完整现场：谁在什么时候、拿什么参数、被什么原因拒的、
-- 发给模型的原文、模型返回了什么、开关当时是开还是关、耗时与异常。
-- id 主键一律 uuidv7（AGENTS.md 数据库约定）；只写 `--` 行注释（splitter 不认块注释）。
CREATE TABLE IF NOT EXISTS second_opinion_events (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    session_id TEXT,
    root_id TEXT,
    tool TEXT NOT NULL,
    tool_args TEXT,
    deny_cause TEXT,
    deny_code TEXT,
    reason TEXT,
    sensitive INTEGER NOT NULL DEFAULT 0,
    switch_on INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    verdict TEXT,
    model TEXT,
    prompt_system TEXT,
    prompt_user TEXT,
    prompt_digest TEXT,
    output TEXT,
    reasoning TEXT,
    token_id TEXT,
    ms INTEGER NOT NULL,
    error TEXT
);
CREATE INDEX IF NOT EXISTS idx_second_opinion_at ON second_opinion_events(at);
CREATE INDEX IF NOT EXISTS idx_second_opinion_session ON second_opinion_events(session_id, at);
CREATE INDEX IF NOT EXISTS idx_second_opinion_status ON second_opinion_events(status, at);
