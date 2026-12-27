-- P1-3 首跑漏斗聚合计数（只存步骤+语言+省份大类日计数，无 PII）
CREATE TABLE IF NOT EXISTS funnel_counts (
  day TEXT NOT NULL, step TEXT NOT NULL, lang TEXT NOT NULL, region_class TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, step, lang, region_class)
);
