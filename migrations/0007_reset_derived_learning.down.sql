-- Migration: 0007_reset_derived_learning
-- DOWN: 被清空的派生学习无法恢复（旧规则集的样本本身不可信）；回退只移除迁移记录。
-- 只写 `--` 行注释；无操作语句保持迁移器可执行。
SELECT 1;
