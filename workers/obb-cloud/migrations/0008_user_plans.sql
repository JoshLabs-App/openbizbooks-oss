-- P1-5 权益基础设施：用户套餐表（无行默认 free，价格未定不收费）
CREATE TABLE IF NOT EXISTS user_plans (user_id TEXT PRIMARY KEY, plan TEXT NOT NULL, updated_at INTEGER NOT NULL);
