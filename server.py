"""Local web server: serves the UI and streams audio into sherpa-onnx."""
import asyncio
import json
import os
import sys
import time
from contextlib import asynccontextmanager

import numpy as np
from fastapi import FastAPI, Request, WebSocket
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

import asr_engine
import kb as kb_mod

ROOT = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(ROOT, "web")

engine = None
engine_error = ""
kb = kb_mod.KnowledgeBase()


@asynccontextmanager
async def lifespan(_app):
    global engine, engine_error
    if not asr_engine.model_ready():
        engine_error = f"模型文件未找到（{asr_engine.MODEL_DIR}），请先运行 start.sh 下载模型。"
        print(f"[asr] {engine_error}", flush=True)
    else:
        t0 = time.time()
        try:
            engine = await asyncio.to_thread(asr_engine.Engine)
            print(
                f"[asr] model loaded in {time.time() - t0:.1f}s, threads={engine.num_threads}",
                flush=True,
            )
        except Exception as e:  # noqa: BLE001
            engine_error = f"模型加载失败：{e}"
            print(f"[asr] {engine_error}", flush=True)
    yield


app = FastAPI(title="Interview ASR", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=WEB_DIR), name="static")


@app.get("/")
async def index():
    return FileResponse(os.path.join(WEB_DIR, "index.html"))


@app.get("/api/status")
async def api_status():
    return {
        "model_ready": engine is not None,
        "model": asr_engine.MODEL_NAME,
        "message": engine_error,
        "sample_rate": asr_engine.SAMPLE_RATE,
    }


def _list_input_devices():
    import sounddevice as sd

    try:
        default_in = sd.default.device[0]
    except Exception:  # noqa: BLE001
        default_in = -1
    devices = []
    for idx, d in enumerate(sd.query_devices()):
        if d.get("max_input_channels", 0) > 0:
            devices.append(
                {
                    "index": idx,
                    "name": d["name"],
                    "default": idx == default_in,
                    "sample_rate": int(d.get("default_samplerate") or 0),
                }
            )
    return devices


@app.get("/api/devices")
async def api_devices():
    try:
        devices = await asyncio.to_thread(_list_input_devices)
        return {"devices": devices}
    except Exception as e:  # noqa: BLE001
        return {"devices": [], "message": str(e)}


# ---------------- 本地知识库 ----------------
@app.get("/api/kb")
async def api_kb():
    return await asyncio.to_thread(kb.stats)


@app.post("/api/kb/upload")
async def api_kb_upload(request: Request, name: str = ""):
    raw = await request.body()
    if not raw:
        return JSONResponse({"error": "文件为空"}, status_code=400)
    if len(raw) > kb_mod.MAX_FILE_BYTES:
        return JSONResponse({"error": "文件超过 5MB 限制"}, status_code=400)
    try:
        meta = await asyncio.to_thread(kb.add_file, name, raw)
    except ValueError as e:
        return JSONResponse({"error": str(e)}, status_code=400)
    stats = await asyncio.to_thread(kb.stats)
    stats["added"] = meta
    return stats


@app.delete("/api/kb/file")
async def api_kb_delete(name: str = ""):
    try:
        removed = await asyncio.to_thread(kb.remove_file, name)
    except ValueError as e:
        return JSONResponse({"error": str(e)}, status_code=400)
    stats = await asyncio.to_thread(kb.stats)
    stats["removed"] = removed
    return stats


@app.post("/api/kb/search")
async def api_kb_search(request: Request):
    try:
        payload = await request.json()
    except Exception:  # noqa: BLE001
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    query = str(payload.get("query") or "")
    top_k = payload.get("k", 4)
    return await asyncio.to_thread(kb.search, query, top_k)


# ---------------- 浏览器采集的音频 ----------------
@app.websocket("/ws/asr")
async def ws_asr(ws: WebSocket):
    await ws.accept()
    source = ws.query_params.get("source", "mic")
    if engine is None:
        await ws.send_json({"type": "error", "message": engine_error or "模型未加载"})
        await ws.close()
        return

    session = engine.create_session(source)
    try:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            data = msg.get("bytes")
            if data is not None:
                if not data:
                    continue
                pcm = np.frombuffer(data, dtype=np.int16)
                samples = pcm.astype(np.float32) / 32768.0
                events = await asyncio.to_thread(session.feed, samples)
                for ev in events:
                    await ws.send_json(ev)
            elif msg.get("text"):
                try:
                    payload = json.loads(msg["text"])
                except ValueError:
                    continue
                if payload.get("type") == "stop":
                    break
    except Exception:  # noqa: BLE001
        pass
    finally:
        events = await asyncio.to_thread(session.finish)
        for ev in events:
            try:
                await ws.send_json(ev)
            except Exception:  # noqa: BLE001
                break
        try:
            await ws.close()
        except Exception:  # noqa: BLE001
            pass


# ---------------- 服务端设备采集（BlackHole 等） ----------------
def _open_input_stream(device_index):
    import sounddevice as sd

    info = sd.query_devices(device_index)
    if info.get("max_input_channels", 0) < 1:
        raise RuntimeError("该设备没有输入通道")
    last_err = None
    candidates = [16000]
    native = int(info.get("default_samplerate") or 0)
    if native and native not in candidates:
        candidates.append(native)
    for rate in candidates:
        try:
            stream = sd.InputStream(
                samplerate=rate, channels=1, dtype="float32", device=device_index
            )
            stream.start()
            return stream, rate
        except Exception as e:  # noqa: BLE001
            last_err = e
    raise RuntimeError(str(last_err))


def _resample_linear(x, src_rate, dst_rate=16000):
    n_out = int(round(len(x) * dst_rate / src_rate))
    if n_out <= 0:
        return np.zeros(0, dtype=np.float32)
    pos = np.arange(n_out, dtype=np.float64) * (src_rate / dst_rate)
    return np.interp(pos, np.arange(len(x), dtype=np.float64), x).astype(np.float32)


async def _pump_device(ws, session, stream, rate, stop_evt):
    block = max(160, int(rate * 0.1))
    try:
        while not stop_evt.is_set():
            data = await asyncio.to_thread(stream.read, block)
            x = data[:, 0] if getattr(data, "ndim", 1) == 2 else data
            x = np.asarray(x, dtype=np.float32)
            if x.size == 0:
                continue
            y = x if rate == 16000 else _resample_linear(x, rate)
            level = float(np.sqrt(np.mean(np.square(y))))
            events = await asyncio.to_thread(session.feed, y)
            for ev in events:
                await ws.send_json(ev)
            await ws.send_json({"type": "level", "source": session.source, "value": level})
    except Exception:  # noqa: BLE001
        pass
    finally:
        try:
            stream.stop()
        except Exception:  # noqa: BLE001
            pass
        try:
            stream.close()
        except Exception:  # noqa: BLE001
            pass


@app.websocket("/ws/device")
async def ws_device(ws: WebSocket):
    await ws.accept()
    source = ws.query_params.get("source", "system")
    if engine is None:
        await ws.send_json({"type": "error", "message": engine_error or "模型未加载"})
        await ws.close()
        return
    try:
        device_index = int(ws.query_params.get("device", ""))
    except ValueError:
        await ws.send_json({"type": "error", "message": "未指定有效的音频输入设备"})
        await ws.close()
        return

    try:
        stream, rate = await asyncio.to_thread(_open_input_stream, device_index)
    except Exception as e:  # noqa: BLE001
        await ws.send_json({"type": "error", "message": f"无法打开音频输入设备：{e}"})
        await ws.close()
        return

    await ws.send_json({"type": "ready", "source": source, "rate": rate})
    session = engine.create_session(source)
    stop_evt = asyncio.Event()
    pump = asyncio.create_task(_pump_device(ws, session, stream, rate, stop_evt))
    try:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            if msg.get("text"):
                try:
                    payload = json.loads(msg["text"])
                except ValueError:
                    continue
                if payload.get("type") == "stop":
                    break
    except Exception:  # noqa: BLE001
        pass
    finally:
        stop_evt.set()
        try:
            await pump
        except Exception:  # noqa: BLE001
            pass
        events = await asyncio.to_thread(session.finish)
        for ev in events:
            try:
                await ws.send_json(ev)
            except Exception:  # noqa: BLE001
                break
        try:
            await ws.close()
        except Exception:  # noqa: BLE001
            pass


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", "8765"))
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
