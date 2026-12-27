-- 回滚 P1-2 文件接入表（R2 文件对象需另行清理 users/<id>/files/ 前缀；账本不受影响）
DROP TABLE IF EXISTS mcp_file_settings;
DROP TABLE IF EXISTS mcp_files;
