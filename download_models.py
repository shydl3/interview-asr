#!/usr/bin/env python3
"""Download the full bilingual streaming Zipformer model (int8) files.

Stdlib only so it can run before the venv exists (start.sh calls it with the
venv python, but plain python3 works too). Files are fetched in parallel byte
ranges from a HuggingFace mirror, which is much faster than the GitHub tarball
on slow / cross-border links.
"""
import os
import sys
import threading
import time
import urllib.error
import urllib.request

MODEL_NAME = "sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20"
REPO = f"csukuangfj/{MODEL_NAME}"
ENDPOINTS = [
    os.environ.get("HF_ENDPOINT", "https://hf-mirror.com"),
    "https://huggingface.co",
]

FILES = {
    "encoder-epoch-99-avg-1.int8.onnx": 181895032,
    "decoder-epoch-99-avg-1.onnx": 13876452,
    "joiner-epoch-99-avg-1.int8.onnx": 3228404,
    "tokens.txt": 56317,
    "bpe.model": 244836,
}

ROOT = os.path.dirname(os.path.abspath(__file__))
MODEL_DIR = os.path.join(ROOT, "models", MODEL_NAME)
CHUNK = 2 * 1024 * 1024
WORKERS = 6
TIMEOUT = 60


def _resolve_endpoint():
    for ep in ENDPOINTS:
        url = f"{ep.rstrip('/')}/{REPO}/resolve/main/tokens.txt"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=15) as r:
                if r.status == 200 and r.read(64):
                    return ep.rstrip("/")
        except Exception as e:  # noqa: BLE001
            print(f"[model] endpoint {ep} unreachable: {e}", flush=True)
    raise SystemExit(
        "[model] 无法连接模型下载源，请设置 HF_ENDPOINT 环境变量后重试。"
    )


def _fetch_range(url, start, end, retries=5):
    last = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(
                url,
                headers={"Range": f"bytes={start}-{end}", "User-Agent": "Mozilla/5.0"},
            )
            with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
                data = r.read()
            if len(data) != end - start + 1:
                raise IOError(f"short read {len(data)} != {end - start + 1}")
            return data
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(1.5 * (attempt + 1))
    raise IOError(f"range {start}-{end} failed: {last}")


def download_file(endpoint, name, size):
    path = os.path.join(MODEL_DIR, name)
    if os.path.exists(path) and os.path.getsize(path) == size:
        print(f"[model] {name} already present", flush=True)
        return
    url = f"{endpoint}/{REPO}/resolve/main/{name}"
    print(f"[model] downloading {name} ({size / 1e6:.1f} MB)", flush=True)
    fd = os.open(path + ".part", os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o644)
    os.ftruncate(fd, size)

    ranges = [(s, min(s + CHUNK - 1, size - 1)) for s in range(0, size, CHUNK)]
    done = [0]
    lock = threading.Lock()
    t0 = time.time()
    last_print = [0.0]

    def worker(s, e):
        data = _fetch_range(url, s, e)
        os.pwrite(fd, data, s)
        with lock:
            done[0] += len(data)
            now = time.time()
            if now - last_print[0] > 2 or done[0] == size:
                last_print[0] = now
                pct = done[0] * 100 / size
                mbps = done[0] / max(now - t0, 0.001) / 1e6
                print(
                    f"[model]   {name}: {pct:5.1f}%  {mbps:.2f} MB/s",
                    flush=True,
                )

    threads = []
    for s, e in ranges:
        t = threading.Thread(target=worker, args=(s, e), daemon=True)
        t.start()
        threads.append(t)
        while sum(1 for x in threads if x.is_alive()) >= WORKERS:
            time.sleep(0.05)
    errors = []
    for t in threads:
        t.join()
    os.close(fd)
    if done[0] != size:
        errors.append(name)
    if errors:
        raise SystemExit(f"[model] download incomplete: {errors}")
    os.replace(path + ".part", path)


def main():
    os.makedirs(MODEL_DIR, exist_ok=True)
    endpoint = _resolve_endpoint()
    print(f"[model] using endpoint {endpoint}", flush=True)
    for name, size in FILES.items():
        download_file(endpoint, name, size)
    print(f"[model] ready in {MODEL_DIR}", flush=True)


if __name__ == "__main__":
    main()
