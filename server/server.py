"""Local zero-dependency HTTP server: static frontend + audio->peaks + JSON persistence."""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import traceback
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
from analyzer import analyze_file  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
DATA = Path(os.environ.get("PULSE_DATA", str(ROOT / "data")))
CHARTS = DATA / "charts"
SCORES = DATA / "scores"
AUDIO = DATA / "audio"
DOWNLOADS = DATA / "downloads"
COVERS = DATA / "covers"
for _d in (DATA, CHARTS, SCORES, AUDIO, DOWNLOADS, COVERS):
    _d.mkdir(parents=True, exist_ok=True)
NETEASE_JS = Path(__file__).resolve().parent / "netease.mjs"
NODE_BIN = shutil.which("node") or "node"
PORT = int(os.environ.get("PULSE_PORT", "8765"))

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
}

SAFE_HASH = lambda s: bool(s) and all(c.isalnum() or c in "-_" for c in s)

MIN_DURATION = 30.0    # reject previews / too-short clips
MIN_BITRATE = 128000   # reject low-bitrate files
MAX_DURATION = 3600.0  # reject absurd files


def _run_node(args: list[str], timeout: int = 90) -> dict:
    """Call the bundled netease.mjs; return parsed JSON from stdout."""
    proc = subprocess.run(
        [NODE_BIN, str(NETEASE_JS), *args],
        capture_output=True, text=True, timeout=timeout,
        encoding="utf-8", errors="replace",
    )
    out = proc.stdout.strip()
    if proc.returncode != 0 or not out:
        msg = (proc.stderr or "").strip().splitlines()
        raise RuntimeError(msg[-1][:300] if msg else "网易云脚本执行失败")
    return json.loads(out)


def _probe(path: Path) -> dict:
    """ffprobe verification. Returns duration/bitrate; raises on invalid files."""
    proc = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries",
         "format=duration,bit_rate:stream=codec_name,codec_type",
         "-of", "json", str(path)],
        capture_output=True, text=True, timeout=30,
        encoding="utf-8", errors="replace",
    )
    if proc.returncode != 0:
        raise RuntimeError("音频文件无法解析（可能是试听片段或损坏文件）")
    info = json.loads(proc.stdout or "{}")
    fmt = info.get("format", {})
    duration = float(fmt.get("duration") or 0)
    bitrate = int(fmt.get("bit_rate") or 0)
    if duration < MIN_DURATION:
        raise RuntimeError(f"音频过短（{duration:.0f}s < {MIN_DURATION:.0f}s），可能不是完整版")
    if duration > MAX_DURATION:
        raise RuntimeError("音频时长异常")
    if bitrate and bitrate < MIN_BITRATE:
        raise RuntimeError(f"码率过低（{bitrate // 1000}kbps < {MIN_BITRATE // 1000}kbps）")
    codecs = [s.get("codec_name") for s in info.get("streams", []) if s.get("codec_type") == "audio"]
    return {"duration": round(duration, 2), "bitrate": bitrate, "codec": codecs[0] if codecs else "unknown"}


def _chart_path(h: str) -> Path:
    return CHARTS / f"{h}.json"


def _score_path(h: str) -> Path:
    return SCORES / f"{h}.json"


def _audio_path(h: str) -> Path:
    # extension-agnostic: store as <hash>.bin, browser sniffs type from bytes
    return AUDIO / f"{h}.bin"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        print(f"[{self.address_string()}] {fmt % args}", flush=True)

    def _send(self, code: int, body: bytes, ctype: str, extra: dict | None = None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code: int = 200):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def _body(self) -> bytes:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 400 * 1024 * 1024:
            return b""
        out = bytearray()
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(min(1 << 20, remaining))
            if not chunk:
                break
            out.extend(chunk)
            remaining -= len(chunk)
        return bytes(out)

    # ---------------- GET ----------------
    def do_GET(self):
        path = unquote(urlparse(self.path).path)

        if path == "/api/health":
            return self._json({"ok": True})

        # Cover art for a cached chart.
        if path.startswith("/api/cover/"):
            h = path[len("/api/cover/"):]
            if not SAFE_HASH(h):
                return self._json({"error": "bad hash"}, 400)
            p = COVERS / f"{h}.jpg"
            if not p.is_file():
                return self._json({"error": "no cover"}, 404)
            self._send(200, p.read_bytes(), "image/jpeg")
            return

        # Serve a previously imported local audio file back to the frontend.
        if path.startswith("/api/netease/file/"):
            sid = path[len("/api/netease/file/"):]
            if not sid.isdigit():
                return self._json({"error": "bad id"}, 400)
            files = sorted(DOWNLOADS.glob(f"{sid}_*.mp3"), key=lambda p: p.stat().st_mtime, reverse=True)
            if not files:
                return self._json({"error": "not found"}, 404)
            p = files[0]
            self._send(200, p.read_bytes(), "audio/mpeg")
            return

        # Netease search (optional module; failures do not affect core game)
        if path == "/api/netease/search":
            from urllib.parse import parse_qs
            q = parse_qs(urlparse(self.path).query).get("q", [""])[0].strip()
            if not q:
                return self._json({"error": "empty keyword"}, 400)
            try:
                return self._json(_run_node(["search", q, "--limit", "30"]))
            except Exception as exc:
                return self._json({"error": str(exc)[:300]}, 500)

        # chart cache lookup
        if path.startswith("/api/chart/"):
            h = path[len("/api/chart/"):]
            if not SAFE_HASH(h):
                return self._json({"error": "bad hash"}, 400)
            p = _chart_path(h)
            if not p.is_file():
                return self._json({"error": "miss"}, 404)
            try:
                return self._json(json.loads(p.read_text(encoding="utf-8")))
            except Exception as exc:
                return self._json({"error": str(exc)[:300]}, 500)

        # score history for a chart
        if path.startswith("/api/scores/"):
            h = path[len("/api/scores/"):]
            if not SAFE_HASH(h):
                return self._json({"error": "bad hash"}, 400)
            p = _score_path(h)
            if not p.is_file():
                return self._json({"scores": []})
            try:
                return self._json({"scores": json.loads(p.read_text(encoding="utf-8"))})
            except Exception as exc:
                return self._json({"scores": [], "error": str(exc)[:300]})

        # list every cached chart with basic info for the home screen
        if path == "/api/charts":
            rows = []
            for p in CHARTS.glob("*.json"):
                try:
                    c = json.loads(p.read_text(encoding="utf-8"))
                    a = c.get("analysis", {})
                    sp = _score_path(p.stem)
                    scores = json.loads(sp.read_text(encoding="utf-8")) if sp.is_file() else []
                    best = max((s.get("score", 0) for s in scores), default=0)
                    rows.append({
                        "hash": p.stem,
                        "name": c.get("name", p.stem),
                        "duration": a.get("duration", 0),
                        "notes": len(c.get("notes", [])),
                        "peaks": a.get("peakCount", 0),
                        "best": best,
                        "plays": len(scores),
                        "audio": _audio_path(p.stem).is_file(),
                    })
                except Exception:
                    pass
            rows.sort(key=lambda r: r.get("name", ""))
            return self._json({"charts": rows})

        # serve cached audio bytes for direct playback of a saved chart
        if path.startswith("/api/audio/"):
            h = path[len("/api/audio/"):]
            if not SAFE_HASH(h):
                return self._json({"error": "bad hash"}, 400)
            p = _audio_path(h)
            if not p.is_file():
                return self._json({"error": "no audio"}, 404)
            name = h
            cp = _chart_path(h)
            if cp.is_file():
                try:
                    name = json.loads(cp.read_text(encoding="utf-8")).get("name", h)
                except Exception:
                    pass
            ctype = "audio/mpeg"
            low = name.lower()
            if low.endswith(".wav"): ctype = "audio/wav"
            elif low.endswith(".flac"): ctype = "audio/flac"
            elif low.endswith(".ogg"): ctype = "audio/ogg"
            elif low.endswith(".m4a"): ctype = "audio/mp4"
            self._send(200, p.read_bytes(), ctype)
            return

        # list all score summaries (for a global history view + power estimate)
        if path == "/api/scores":
            rows = []
            bests = []
            for p in SCORES.glob("*.json"):
                try:
                    arr = json.loads(p.read_text(encoding="utf-8"))
                    if arr:
                        best = max(x.get("score", 0) for x in arr)
                        rows.append({"hash": p.stem, "count": len(arr), "best": best})
                        bests.append(best)
                except Exception:
                    pass
            return self._json({"charts": rows, "bests": bests})

        if path in ("/", ""):
            path = "/index.html"
        target = (WEB / path.lstrip("/")).resolve()
        if not str(target).startswith(str(WEB.resolve())) or not target.is_file():
            return self._json({"error": "not found"}, 404)
        self._send(200, target.read_bytes(), MIME.get(target.suffix, "application/octet-stream"))

    # ---------------- POST ----------------
    def do_POST(self):
        path = urlparse(self.path).path

        # Netease import: download to local DATA only -> verify -> return local path.
        if path == "/api/netease/import":
            raw = self._body()
            try:
                req = json.loads(raw)
                sid = int(req.get("id") or 0)
                name = str(req.get("name") or "")[:200]
                artist = str(req.get("artist") or "")[:200]
                if sid <= 0 or not name:
                    return self._json({"error": "invalid song"}, 400)
                # Download straight to the local downloads dir (never uploaded anywhere).
                safe = "".join(c if c.isalnum() or c in "-_ ()[]" else "_" for c in name).strip()[:100] or str(sid)
                out = DOWNLOADS / f"{sid}_{safe}.mp3"
                tmp_cover = COVERS / f"_tmp_{sid}.jpg"
                _run_node([
                    "download", str(sid),
                    "--out", str(out),
                    "--name", name,
                    "--artist", artist,
                    "--cover", str(tmp_cover),
                ], timeout=150)
                if not out.is_file() or out.stat().st_size < 100000:
                    raise RuntimeError("下载文件异常")
                probe = _probe(out)
                # Use a stable hash for the downloaded file so it joins the chart cache.
                h = hashlib.sha1(f"{sid}|{name}|{out.stat().st_size}".encode("utf-8")).hexdigest()[:12]
                if tmp_cover.is_file():
                    tmp_cover.replace(COVERS / f"{h}.jpg")
                cover_path = COVERS / f"{h}.jpg"
                return self._json({
                    "ok": True, "hash": h, "name": name, "artist": artist,
                    "path": str(out), "size": out.stat().st_size, "probe": probe,
                    "cover": f"/api/cover/{h}" if cover_path.is_file() else None,
                })
            except subprocess.TimeoutExpired:
                return self._json({"error": "下载超时"}, 500)
            except Exception as exc:
                traceback.print_exc()
                return self._json({"error": str(exc)[:400]}, 500)

        if path == "/api/analyze":
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 400 * 1024 * 1024:
                return self._json({"error": "invalid audio size"}, 400)
            suffix = Path(unquote(self.headers.get("X-Filename", "audio.bin"))).suffix or ".bin"
            tmp = Path(tempfile.gettempdir()) / f"pulse_upload_{os.getpid()}_{id(self)}{suffix}"
            try:
                remaining = length
                with tmp.open("wb") as f:
                    while remaining > 0:
                        chunk = self.rfile.read(min(1 << 20, remaining))
                        if not chunk:
                            break
                        f.write(chunk)
                        remaining -= len(chunk)
                return self._json(analyze_file(tmp))
            except Exception as exc:
                traceback.print_exc()
                return self._json({"error": str(exc)[:500]}, 500)
            finally:
                try:
                    tmp.unlink(missing_ok=True)
                except OSError:
                    pass

        if path == "/api/audio":
            h = self.headers.get("X-Chart-Hash", "")
            if not SAFE_HASH(h):
                return self._json({"error": "bad hash"}, 400)
            raw = self._body()
            if not raw:
                return self._json({"error": "empty"}, 400)
            try:
                p = _audio_path(h)
                tmp = p.with_suffix(".tmp")
                tmp.write_bytes(raw)
                tmp.replace(p)
                return self._json({"ok": True, "bytes": len(raw)})
            except Exception as exc:
                return self._json({"error": str(exc)[:300]}, 500)

        if path == "/api/chart":
            h = self.headers.get("X-Chart-Hash", "")
            if not SAFE_HASH(h):
                return self._json({"error": "bad hash"}, 400)
            raw = self._body()
            try:
                payload = json.loads(raw)
                payload["_savedAt"] = datetime.now(timezone.utc).isoformat()
                tmp = _chart_path(h).with_suffix(".tmp")
                tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
                tmp.replace(_chart_path(h))
                return self._json({"ok": True})
            except Exception as exc:
                return self._json({"error": str(exc)[:300]}, 500)

        if path == "/api/scores":
            h = self.headers.get("X-Chart-Hash", "")
            if not SAFE_HASH(h):
                return self._json({"error": "bad hash"}, 400)
            raw = self._body()
            try:
                entry = json.loads(raw)
                entry["_at"] = datetime.now(timezone.utc).isoformat()
                p = _score_path(h)
                arr = json.loads(p.read_text(encoding="utf-8")) if p.is_file() else []
                arr.append(entry)
                arr = arr[-100:]  # keep latest 100
                tmp = p.with_suffix(".tmp")
                tmp.write_text(json.dumps(arr, ensure_ascii=False, indent=1), encoding="utf-8")
                tmp.replace(p)
                return self._json({"ok": True, "count": len(arr)})
            except Exception as exc:
                return self._json({"error": str(exc)[:300]}, 500)

        return self._json({"error": "not found"}, 404)


def main():
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"PulseForge rhythm server: http://127.0.0.1:{PORT}", flush=True)
    print(f"Data: {DATA}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
