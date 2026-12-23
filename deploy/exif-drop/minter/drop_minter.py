#!/usr/bin/env python3
"""Loopback-only multi-link permanent reverse-share page, session minter & admin API."""

from __future__ import annotations

import datetime
import html
import json
import os
import re
import subprocess
import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

BIND_HOST = "127.0.0.1"
BIND_PORT = 18442
ERUGO_LOCAL_URL = "http://127.0.0.1:18441"
ERUGO_CONTAINER = "erugo-app-1"
MINT_SCRIPT = os.environ.get("DROP_MINT_SCRIPT", "/usr/local/share/erugo-drop-mint.php")
LINKS_FILE = Path("/opt/erugo/minter/links.json")
PUBLIC_ORIGIN = os.environ.get("DROP_PUBLIC_ORIGIN", "https://drop.example.com")

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,31}$")

RESERVED_SLUGS = {
    "api", "app", "auth", "admin", "assets", "backgrounds", "build", "docs",
    "drop-admin", "erugo", "exif-guard", "exif-guard-api", "favicon", "file",
    "files", "health", "images", "index", "invite", "liveshare", "liveshares",
    "login", "logout", "mint", "public", "register", "reset-password", "robots",
    "setting", "settings", "setup", "share", "shares", "sitemap", "static",
    "storage", "tusd", "upload", "uploads", "user", "users",
}

MINT_SEMAPHORE = threading.Semaphore(2)
STORE_LOCK = threading.Lock()
CST = datetime.timezone(datetime.timedelta(hours=8))


def now_iso() -> str:
    return datetime.datetime.now(CST).isoformat(timespec="seconds")


def load_store() -> dict:
    with STORE_LOCK:
        if not LINKS_FILE.exists():
            data = {
                "links": [
                    {
                        "slug": os.environ.get("DROP_DEFAULT_SLUG", "drop"),
                        "label": os.environ.get("DROP_DEFAULT_LABEL", "默认原图通道"),
                        "enabled": True,
                        "created_at": now_iso(),
                        "uses": 0,
                        "last_used_at": None,
                    }
                ]
            }
            _save_store_unlocked(data)
            return data
        try:
            raw = json.loads(LINKS_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and isinstance(raw.get("links"), list):
                return raw
        except Exception:
            pass
        return {"links": []}


def _save_store_unlocked(data: dict) -> None:
    LINKS_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = LINKS_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, LINKS_FILE)


def mutate_store(fn):
    with STORE_LOCK:
        if not LINKS_FILE.exists():
            data = {
                "links": [
                    {
                        "slug": os.environ.get("DROP_DEFAULT_SLUG", "drop"),
                        "label": os.environ.get("DROP_DEFAULT_LABEL", "默认原图通道"),
                        "enabled": True,
                        "created_at": now_iso(),
                        "uses": 0,
                        "last_used_at": None,
                    }
                ]
            }
            _save_store_unlocked(data)
        else:
            data = json.loads(LINKS_FILE.read_text(encoding="utf-8"))
        result = fn(data)
        _save_store_unlocked(data)
        return result


def verify_erugo_admin(cookie_header: str, auth_header: str) -> tuple[bool, str]:
    access_token = ""
    if auth_header and auth_header.lower().startswith("bearer "):
        access_token = auth_header[7:].strip()

    if not access_token and cookie_header:
        req = urllib.request.Request(
            f"{ERUGO_LOCAL_URL}/api/auth/refresh",
            data=b"",
            method="POST",
            headers={"Cookie": cookie_header, "Accept": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                if resp.status != 200:
                    return False, "Unauthorized"
                body = json.loads(resp.read().decode("utf-8"))
                data = body.get("data") or {}
                if data.get("guest"):
                    return False, "Forbidden"
                access_token = str(data.get("access_token") or "")
        except urllib.error.HTTPError:
            return False, "Unauthorized"
        except Exception:
            return False, "Auth backend unreachable"

    if not access_token:
        return False, "Unauthorized"

    req2 = urllib.request.Request(
        f"{ERUGO_LOCAL_URL}/api/users",
        method="GET",
        headers={"Authorization": f"Bearer {access_token}", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req2, timeout=5) as resp:
            return resp.status == 200, "OK"
    except urllib.error.HTTPError as exc:
        return False, ("Admin required" if exc.code == 403 else "Unauthorized")
    except Exception:
        return False, "Auth check failed"


def build_drop_page_html(slug: str, label: str, origin: str) -> str:
    safe_label = html.escape(label or slug)
    safe_slug = html.escape(slug)
    cfg_json = json.dumps({"slug": slug, "label": label or slug, "origin": origin}, ensure_ascii=False)
    return f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>原图无损上传（{safe_label}）</title>
  <link rel="stylesheet" href="/exif-guard/drop.css?v=5" />
</head>
<body>
  <div class="wrap">
    <div class="inapp-banner" id="inappBanner" style="display:none;">
      <div class="inapp-head">
        <span>⚠ 请改用系统浏览器（Safari）打开</span>
        <span class="inapp-arrow">点右上角「···」↗</span>
      </div>
      <p class="inapp-text">
        检测到当前在 <strong>微信 / QQ 内置浏览器</strong> 中打开，内置浏览器可能会自动压缩照片或抹除 EXIF/GPS。请点右上角 <strong>「···」→「在默认浏览器（Safari）中打开」</strong>，或复制链接到 Safari 打开。
      </p>
      <div class="inapp-actions">
        <button type="button" class="copy-link-btn" id="copyUrlBtn">复制本页链接</button>
        <span class="copy-tip" id="copyTip"></span>
      </div>
    </div>

    <div class="card" id="mainCard">
      <div class="header-row">
        <h1 class="title">📸 原图无损上传</h1>
        <span class="channel-pill">/{safe_slug} · 免登录</span>
      </div>
      <p class="subtitle">
        原始字节直传、零压缩，完整保留拍摄时间、机型与 GPS 定位；无需注册账号，上传完成即自动送达。
      </p>

      <div class="guide-box" id="guideBox">
        <div class="guide-head" id="guideHead">
          <span>📱 iPhone 原图保 EXIF 选图步骤</span>
          <button type="button" class="guide-toggle" id="guideToggle">收起</button>
        </div>
        <div class="guide-body">
          <ol class="guide-steps">
            <li>在 <strong>Safari</strong> 点下方上传 → 选 <strong>「照片图库」</strong></li>
            <li>勾选完照片后，点左下角 <strong>「选项」</strong> → 打开 <strong>「位置」</strong>、格式选 <strong>「当前」</strong></li>
          </ol>
          <div class="guide-note">
            💡 选完照片后下方会立即自动检测 <strong>✓ 完整 EXIF / ⚠ 缺少 GPS</strong>；若想 100% 原始字节零改动，也可先在相册「存储到“文件”」，再点下方选「选取文件」。
          </div>
        </div>
      </div>

      <label class="dropzone" id="dropzone" for="fileInput">
        <div class="drop-icon">⬆️</div>
        <div class="drop-main">点击选择照片或视频（可一次多选）</div>
        <div class="drop-sub">支持原版 HEIC / JPG / PNG / RAW / MOV / MP4 · 自动检测 EXIF</div>
      </label>
      <input type="file" id="fileInput" class="sr-file-input" multiple />

      <div class="summary-bar" id="summaryBar"></div>
      <div class="file-list" id="fileList"></div>

      <div class="field-row">
        <label class="field-label" for="noteInput">备注（可选，方便区分这批照片）</label>
        <input class="text-input" id="noteInput" type="text" maxlength="100" placeholder="例如：今天拍的合照（留空自动按时间命名）" />
      </div>

      <div class="progress-wrap" id="progressWrap">
        <div class="progress-track"><div class="progress-fill" id="progressFill"></div></div>
        <div class="progress-text">
          <span id="progressLeft">准备传输…</span>
          <span id="progressRight">0%</span>
        </div>
        <div class="progress-sub">
          <span id="progressSubLeft"></span>
          <span id="progressSubRight"></span>
        </div>
        <div class="awake-tip">📱 上传期间请保持亮屏，不要切回微信或锁屏</div>
      </div>

      <div class="ok-box" id="okBox"></div>
      <div class="err-box" id="errBox"></div>

      <button type="button" class="upload-btn empty-btn" id="emptyBtn" disabled>请先点击上方区域选择照片或视频</button>
    </div>

    <div class="card done-card" id="doneCard">
      <div class="done-icon">✅</div>
      <h2 class="done-title">原图已无损送达！</h2>
      <p class="done-desc" id="doneDesc"></p>
      <button type="button" class="again-btn" id="againBtn">继续上传下一批原图</button>
    </div>

    <div class="footer-note">
      通道：{safe_label}（/{safe_slug}） · 4 MB 断点续传 · 原字节零压缩 · 默认保留 7 天自动清理
    </div>
  </div>

  <div class="sticky-dock" id="stickyDock">
    <div class="sticky-dock-inner">
      <div class="dock-status" id="dockStatus"></div>
      <div class="dock-prog" id="dockProg">
        <div class="dock-prog-track"><div class="dock-prog-fill" id="dockProgFill"></div></div>
        <div class="dock-prog-meta">
          <span id="dockProgLeft">准备传输…</span>
          <span id="dockProgRight">0%</span>
        </div>
      </div>
      <button type="button" class="upload-btn" id="dockUploadBtn" disabled>请先选择照片或视频</button>
      <button type="button" class="secondary-btn" id="dockPartialBtn" style="display:none;"></button>
    </div>
  </div>
  <script>window.__DROP_CONFIG__ = {cfg_json};</script>
  <script src="/exif-guard/exifr.lite.umd.js?v=5" defer></script>
  <script src="/exif-guard/drop.js?v=5" defer></script>
</body>
</html>
"""


def build_status_html(title: str, heading: str, message: str) -> str:
    return f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{html.escape(title)}</title>
  <style>
    body {{
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
      background: #f8fafc; color: #0f172a; display: grid; place-items: center;
      min-height: 100vh; padding: 20px;
    }}
    .box {{
      max-width: 440px; background: #fff; border-radius: 16px; padding: 24px;
      box-shadow: 0 10px 30px rgba(15, 23, 42, 0.08); border: 1px solid #e2e8f0;
    }}
    h1 {{ margin: 0 0 10px; font-size: 19px; }}
    p {{ margin: 0; font-size: 14px; line-height: 1.65; color: #475569; }}
    a {{ color: #4f46e5; font-weight: 600; }}
  </style>
</head>
<body>
  <div class="box">
    <h1>{html.escape(heading)}</h1>
    <p>{message}</p>
  </div>
</body>
</html>
"""


class MinterHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:
        return

    def _send_html(self, status: int, content: str) -> None:
        body = content.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> tuple[dict | None, str | None]:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None, "Invalid Content-Length"
        if length <= 0 or length > 65536:
            return None, "Invalid payload size"
        raw = self.rfile.read(length)
        try:
            obj = json.loads(raw.decode("utf-8"))
        except Exception:
            return None, "Invalid JSON"
        if not isinstance(obj, dict):
            return None, "JSON object expected"
        return obj, None

    def _require_admin(self, check_csrf: bool = False) -> bool:
        if check_csrf and self.headers.get("X-Requested-With") != "ErugoExifGuard":
            self._send_json(403, {"status": "error", "message": "Missing CSRF header"})
            return False
        ok, msg = verify_erugo_admin(
            self.headers.get("Cookie", ""),
            self.headers.get("Authorization", ""),
        )
        if not ok:
            code = 403 if msg == "Admin required" else 401
            self._send_json(code, {"status": "error", "message": msg})
            return False
        return True

    def _current_origin(self) -> str:
        host = self.headers.get("X-Forwarded-Host") or self.headers.get("Host") or ""
        proto = self.headers.get("X-Forwarded-Proto") or "https"
        if host and not host.startswith("127.0.0.1"):
            return f"{proto}://{host}"
        return PUBLIC_ORIGIN

    def _find_entry(self, raw_slug: str) -> tuple[str, dict | None]:
        slug = raw_slug.strip().lower()
        if not SLUG_RE.match(slug) or slug in RESERVED_SLUGS:
            return slug, None
        store = load_store()
        entry = next((item for item in store.get("links", []) if item.get("slug") == slug), None)
        return slug, entry

    def _handle_drop_page(self, raw_slug: str) -> None:
        slug, entry = self._find_entry(raw_slug)
        if not entry:
            self._send_html(404, build_status_html("404", "通道不存在", f"未找到上传通道 <code>/{html.escape(slug)}</code>，请联系管理员确认链接。"))
            return
        if not entry.get("enabled", True):
            self._send_html(403, build_status_html("通道已暂停", "上传通道已暂停使用", f"通道 <code>/{html.escape(slug)}</code> 当前已被管理员暂停，请联系管理员重新开启。"))
            return
        self._send_html(200, build_drop_page_html(slug, str(entry.get("label") or slug), self._current_origin()))

    def _handle_create_session(self, raw_slug: str) -> None:
        if self.headers.get("X-Requested-With") != "ErugoDrop":
            self._send_json(403, {"status": "error", "message": "Forbidden"})
            return

        slug, entry = self._find_entry(raw_slug)
        if not entry:
            self._send_json(404, {"status": "error", "message": "上传通道不存在"})
            return
        if not entry.get("enabled", True):
            self._send_json(403, {"status": "error", "message": "该上传通道已暂停使用"})
            return

        acquired = MINT_SEMAPHORE.acquire(timeout=5)
        if not acquired:
            self._send_json(503, {"status": "error", "message": "服务器繁忙，请稍后重试"})
            return

        try:
            proc = subprocess.run(
                [
                    "docker", "exec", "-u", "erugo", ERUGO_CONTAINER,
                    "php", MINT_SCRIPT, slug, str(entry.get("label") or slug),
                ],
                capture_output=True, text=True, timeout=12, check=False,
            )
        except subprocess.TimeoutExpired:
            self._send_json(504, {"status": "error", "message": "建立上传会话超时，请重试"})
            return
        finally:
            MINT_SEMAPHORE.release()

        if proc.returncode != 0:
            self._send_json(502, {"status": "error", "message": "上传服务暂未就绪，请稍后重试"})
            return

        lines = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
        if not lines:
            self._send_json(502, {"status": "error", "message": "服务端返回为空"})
            return

        try:
            mint_payload = json.loads(lines[-1])
        except json.JSONDecodeError:
            self._send_json(502, {"status": "error", "message": "解析上传会话失败"})
            return

        st = mint_payload.get("status")
        if st == "setup_needed":
            self._send_json(503, {"status": "error", "message": "站点尚未初始化管理员账号"})
            return
        if st == "disabled":
            self._send_json(403, {"status": "error", "message": "反向分享功能已关闭"})
            return
        if st != "ok" or not mint_payload.get("token"):
            self._send_json(502, {"status": "error", "message": "签发上传令牌失败"})
            return

        # Exchange encrypted invite token for guest Bearer JWT locally (0ms network overhead)
        accept_body = json.dumps({"token": mint_payload["token"]}).encode("utf-8")
        req = urllib.request.Request(
            f"{ERUGO_LOCAL_URL}/api/reverse-shares/accept",
            data=accept_body,
            method="POST",
            headers={"Content-Type": "application/json", "Accept": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                accept_data = json.loads(resp.read().decode("utf-8"))
        except Exception:
            self._send_json(502, {"status": "error", "message": "激活访客会话失败，请重试"})
            return

        access_token = str((accept_data.get("data") or {}).get("access_token") or "")
        if not access_token:
            self._send_json(502, {"status": "error", "message": "未获取到上传凭证"})
            return

        # Fetch max_share_size from local /api/health
        max_share_size = 0
        try:
            with urllib.request.urlopen(f"{ERUGO_LOCAL_URL}/api/health", timeout=4) as hresp:
                hdata = json.loads(hresp.read().decode("utf-8"))
                max_share_size = int((hdata.get("data") or {}).get("max_share_size") or 0)
        except Exception:
            pass

        def _bump(data: dict) -> None:
            for item in data.get("links", []):
                if item.get("slug") == slug:
                    item["uses"] = int(item.get("uses") or 0) + 1
                    item["last_used_at"] = now_iso()
                    break

        try:
            mutate_store(_bump)
        except Exception:
            pass

        self._send_json(
            200,
            {
                "status": "success",
                "slug": slug,
                "label": str(entry.get("label") or slug),
                "access_token": access_token,
                "max_share_size": max_share_size,
                "default_expiry_days": 7,
                "max_expiry_days": 10,
            },
        )

    def do_HEAD(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/health":
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", "3")
            self.end_headers()
            return
        m = re.match(r"^/mint/([a-zA-Z0-9][a-zA-Z0-9_-]{1,31})/?$", path)
        if m:
            _, entry = self._find_entry(m.group(1))
            if not entry:
                self.send_response(404)
            elif not entry.get("enabled", True):
                self.send_response(403)
            else:
                self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return
        self.send_response(404)
        self.end_headers()

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/health":
            body = b"ok\n"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if path in ("/exif-guard-api/links", "/exif-guard-api/links/"):
            if not self._require_admin(check_csrf=False):
                return
            store = load_store()
            self._send_json(
                200,
                {
                    "status": "success",
                    "origin": self._current_origin(),
                    "reserved": sorted(RESERVED_SLUGS),
                    "links": store.get("links", []),
                },
            )
            return

        m = re.match(r"^/mint/([a-zA-Z0-9][a-zA-Z0-9_-]{1,31})/?$", path)
        if m:
            self._handle_drop_page(m.group(1))
            return

        self._send_html(404, build_status_html("404", "页面不存在", "未找到对应路径。"))

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        ms = re.match(r"^/exif-guard-api/session/([a-zA-Z0-9][a-zA-Z0-9_-]{1,31})/?$", path)
        if ms:
            self._handle_create_session(ms.group(1))
            return

        if path not in ("/exif-guard-api/links", "/exif-guard-api/links/"):
            self._send_json(404, {"status": "error", "message": "Not found"})
            return
        if not self._require_admin(check_csrf=True):
            return

        body, err = self._read_json_body()
        if err or body is None:
            self._send_json(400, {"status": "error", "message": err or "Invalid body"})
            return

        slug = str(body.get("slug") or "").strip().lower().lstrip("/")
        label = str(body.get("label") or "").strip()[:48] or slug

        if not SLUG_RE.match(slug):
            self._send_json(
                400,
                {"status": "error", "message": "路径仅支持 2~32 位小写字母、数字、短横线(-)和下划线(_)，且须以字母或数字开头"},
            )
            return
        if slug in RESERVED_SLUGS:
            self._send_json(400, {"status": "error", "message": f"/{slug} 为系统保留路径，请换一个名称"})
            return

        def _create(data: dict):
            links = data.setdefault("links", [])
            if len(links) >= 50:
                return ("limit", None)
            if any(item.get("slug") == slug for item in links):
                return ("exists", None)
            new_item = {
                "slug": slug,
                "label": label,
                "enabled": True,
                "created_at": now_iso(),
                "uses": 0,
                "last_used_at": None,
            }
            links.append(new_item)
            return ("ok", new_item)

        res, item = mutate_store(_create)
        if res == "limit":
            self._send_json(400, {"status": "error", "message": "最多创建 50 个永久链接"})
            return
        if res == "exists":
            self._send_json(409, {"status": "error", "message": f"/{slug} 已存在"})
            return

        self._send_json(201, {"status": "success", "link": item})

    def do_PATCH(self) -> None:
        parsed = urlparse(self.path)
        m = re.match(r"^/exif-guard-api/links/([a-zA-Z0-9][a-zA-Z0-9_-]{1,31})/?$", parsed.path)
        if not m:
            self._send_json(404, {"status": "error", "message": "Not found"})
            return
        if not self._require_admin(check_csrf=True):
            return

        slug = m.group(1).lower()
        body, err = self._read_json_body()
        if err or body is None:
            self._send_json(400, {"status": "error", "message": err or "Invalid body"})
            return

        def _update(data: dict):
            for item in data.get("links", []):
                if item.get("slug") == slug:
                    if "enabled" in body:
                        item["enabled"] = bool(body["enabled"])
                    if "label" in body:
                        lbl = str(body["label"] or "").strip()[:48]
                        if lbl:
                            item["label"] = lbl
                    return item
            return None

        updated = mutate_store(_update)
        if not updated:
            self._send_json(404, {"status": "error", "message": f"/{slug} 不存在"})
            return
        self._send_json(200, {"status": "success", "link": updated})

    def do_DELETE(self) -> None:
        parsed = urlparse(self.path)
        m = re.match(r"^/exif-guard-api/links/([a-zA-Z0-9][a-zA-Z0-9_-]{1,31})/?$", parsed.path)
        if not m:
            self._send_json(404, {"status": "error", "message": "Not found"})
            return
        if not self._require_admin(check_csrf=True):
            return

        slug = m.group(1).lower()

        def _delete(data: dict) -> bool:
            links = data.get("links", [])
            before = len(links)
            data["links"] = [item for item in links if item.get("slug") != slug]
            return len(data["links"]) < before

        deleted = mutate_store(_delete)
        if not deleted:
            self._send_json(404, {"status": "error", "message": f"/{slug} 不存在"})
            return
        self._send_json(200, {"status": "success", "deleted": slug})


def main() -> None:
    load_store()
    server = ThreadingHTTPServer((BIND_HOST, BIND_PORT), MinterHandler)
    server.serve_forever()


if __name__ == "__main__":
    main()
