"""WSRX 隧道感知的 HTTP 客户端（本机 CTF 常备件）

要点（都是 2026-10-16 SUSCTF 那场踩出来的）：
  · WSRX 桥并发 >3 会被压垮（502/429）⇒ 默认 2 并发 + 指数退避
  · 隧道延迟约 1.4s/请求（新建连接更慢）⇒ 超时给足
  · 清掉代理环境变量再跑（HTTPS_PROXY/NODE_USE_ENV_PROXY 会毁掉 fetch/requests）

用法：
    from http import Client          # 本文件放在 sys.path 里
    c = Client("http://127.0.0.1:18099")
    st, body = c.get("/health")
    st, js   = c.post_json("/ask", {"session_id": sid, "question": "x"})
    st, bs   = c.post_form("/deploy/web", {"package": b64})
"""
import json
import os
import random
import time
import urllib.error
import urllib.parse
import urllib.request

for _v in ("HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy",
           "NODE_USE_ENV_PROXY", "NO_PROXY", "no_proxy"):
    os.environ.pop(_v, None)

DEFAULT_RETRY_CODES = (429, 500, 502, 503, 504)


class Client:
    def __init__(self, base, timeout=90, retries=5, verbose=False):
        self.base = base.rstrip("/")
        self.timeout = timeout
        self.retries = retries
        self.verbose = verbose

    # ---- 底层 ----
    def _req(self, method, path, data=None, headers=None, retry_codes=DEFAULT_RETRY_CODES,
             raw=False):
        url = self.base + path
        last = None
        for attempt in range(self.retries):
            r = urllib.request.Request(url, data=data, method=method)
            for k, v in (headers or {}).items():
                r.add_header(k, v)
            try:
                with urllib.request.urlopen(r, timeout=self.timeout) as x:
                    body = x.read()
                    if self.verbose:
                        print("[%s %s] %s %d B" % (method, path, x.status, len(body)))
                    return x.status, (body if raw else body.decode("utf-8", "replace"))
            except urllib.error.HTTPError as e:
                body = e.read()
                if e.code in retry_codes and attempt + 1 < self.retries:
                    time.sleep(0.7 * (2 ** attempt) + random.random() * 0.3)
                    last = (e.code, body)
                    continue
                return e.code, (body if raw else body.decode("utf-8", "replace"))
            except Exception as e:                      # 连接被桥掐断
                last = (0, str(e))
                time.sleep(0.7 * (2 ** attempt) + random.random() * 0.3)
        return last if last else (0, "")

    # ---- 便捷方法 ----
    def get(self, path, **kw):
        return self._req("GET", path, **kw)

    def post_json(self, path, obj, **kw):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        return self._req("POST", path, data, {"Content-Type": "application/json"}, **kw)

    def post_form(self, path, fields, **kw):
        data = urllib.parse.urlencode(fields).encode()
        return self._req("POST", path, data,
                         {"Content-Type": "application/x-www-form-urlencoded"}, **kw)

    def post_raw(self, path, body, ctype="application/octet-stream", **kw):
        return self._req("POST", path, body, {"Content-Type": ctype}, **kw)

    def delete(self, path, **kw):
        return self._req("DELETE", path, **kw)

    # ---- 组合件 ----
    def json_or_none(self, path, **kw):
        st, body = self.get(path, **kw)
        try:
            return st, json.loads(body)
        except Exception:
            return st, None


def extract(pattern, text, group=1, flags=0):
    """常用：从响应里抠一个正则组"""
    import re
    m = re.search(pattern, text, flags)
    return m.group(group) if m else None
