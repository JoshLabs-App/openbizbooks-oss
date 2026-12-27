-- 回滚 0002：删掉 OAuth/连接/审计表（静态与 OAuth token 随之全部失效，旧 platform=mcp 会话令牌不受影响）。
DROP TABLE IF EXISTS mcp_audit_log;
DROP TABLE IF EXISTS mcp_connections;
DROP TABLE IF EXISTS oauth_login_sessions;
DROP TABLE IF EXISTS oauth_authorizations;
DROP TABLE IF EXISTS oauth_clients;
