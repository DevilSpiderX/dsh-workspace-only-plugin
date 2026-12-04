-- Migration: 0006_second_opinion
-- DOWN: 撤销 T48 的二次审批审计表。该表只存审计副本（模型判定与提示词留痕），
-- 撤销不影响门禁语义：没有它时二次审批照常工作，只是失去事后定位能力。
-- 注意：索引随表一起消失，无需单独 DROP；只写 `--` 行注释。
DROP TABLE IF EXISTS second_opinion_events;
