-- 回滚 P1 信任策略表（策略/审计/统计一并删除；账本不受影响，自动入账随之停用）
DROP TABLE IF EXISTS trust_events;
DROP TABLE IF EXISTS trust_audit;
DROP TABLE IF EXISTS trust_policy_audit;
DROP TABLE IF EXISTS trust_policy_versions;
DROP TABLE IF EXISTS trust_policies;
