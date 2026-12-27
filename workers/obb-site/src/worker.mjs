// 用途：openbizbooks.com 静态站点入口。
// 背景：Workers 静态资产默认 html_handling 会把 /app.html 307 到 /app，而 Android PackStore 的热更按清单
// 逐字节拉取 ./app.html，遇到 3xx 会中断整包更新（表现为「检查更新」永远提示已是最新）。因此站点改用
// html_handling: "none"（.html 直出 200），并由本 Worker 复原干净链接（/ → index.html、/app → app.html）。
const htmlHeaders = (res) => {
  const headers = new Headers(res.headers);
  headers.set('content-type', 'text/html; charset=utf-8');
  return headers;
};

async function asset(env, request, path) {
  const url = new URL(request.url);
  url.pathname = path;
  return env.ASSETS.fetch(new Request(url.toString(), request));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/') {
      const res = await asset(env, request, '/index.html');
      return new Response(res.body, { status: res.status, headers: htmlHeaders(res) });
    }

    if (path === '/app' || path === '/app.html') {
      const res = await asset(env, request, '/app.html.bin');
      if (res.status !== 200) return res;
      if (path === '/app.html' && url.searchParams.has('v')) {
        // iOS / Android PackStore 带着 ?v=<sha8> 拉取热更包 HTML 并逐字节校验 SHA-256。
        // 返回 application/octet-stream + no-transform，彻底阻断 Cloudflare Web Analytics 边缘自动注入 beacon.min.js。
        const headers = new Headers(res.headers);
        headers.set('content-type', 'application/octet-stream');
        headers.set('cache-control', 'no-store, no-transform');
        return new Response(res.body, { status: 200, headers });
      }
      return new Response(res.body, { status: 200, headers: htmlHeaders(res) });
    }

    const last = path.split('/').pop() || '';
    if (!last.includes('.')) {
      const res = await asset(env, request, `${path}.html`);
      if (res.status === 200) return new Response(res.body, { status: 200, headers: htmlHeaders(res) });
      return res;
    }

    return env.ASSETS.fetch(request);
  },
};
