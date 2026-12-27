#!/usr/bin/env python3
# 用途：本地预览静态服务（禁用缓存，改完刷新即生效）。用法：python3 scripts/dev-serve.py [端口]，默认 8791，目录 apps/web。
import http.server, os, sys
class H(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()
    def log_message(self, *a): pass
os.chdir(os.path.join(os.path.dirname(__file__), '..', 'apps', 'web'))
http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1]) if len(sys.argv) > 1 else 8791), H).serve_forever()
