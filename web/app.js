(() => {
  "use strict";

  const $ = (sel) => document.querySelector(sel);
  const STORAGE_KEY = "interview-transcript-v1";
  const PREFS_KEY = "interview-prefs-v1";
  const LABEL = { system: "系统音频", mic: "麦克风" };
  const FRAME_SAMPLES = 1600; // 100ms @ 16kHz
  const SYS_VOICE_RMS = 0.004; // 系统音频音量超过此值视为“在说话”
  const SYS_HANGOVER_MS = 800; // 系统音频停止后继续保持避让的时长

  const ZERO_FRAME = new Int16Array(FRAME_SAMPLES).buffer;

  const els = {
    statusPill: $("#statusPill"),
    statusText: $("#statusText"),
    timer: $("#timer"),
    exportBtn: $("#exportBtn"),
    clearBtn: $("#clearBtn"),
    sysEnabled: $("#sysEnabled"),
    sysMode: $("#sysMode"),
    sysDevice: $("#sysDevice"),
    pickRow: $("#pickRow"),
    pickSystemBtn: $("#pickSystemBtn"),
    systemPicked: $("#systemPicked"),
    micEnabled: $("#micEnabled"),
    micDevice: $("#micDevice"),
    duckMic: $("#duckMic"),
    chat: $("#chat"),
    emptyHint: $("#emptyHint"),
    messages: $("#messages"),
    liveZone: $("#liveZone"),
    banner: $("#banner"),
    bannerText: $("#bannerText"),
    bannerClose: $("#bannerClose"),
    toggleBtn: $("#toggleBtn"),
    shareVideo: $("#shareVideo"),
    kbFile: $("#kbFile"),
    kbFiles: $("#kbFiles"),
    kbResultsHead: $("#kbResultsHead"),
    kbQueryLabel: $("#kbQueryLabel"),
    kbClearResults: $("#kbClearResults"),
    kbResults: $("#kbResults"),
  };

  const state = {
    running: false,
    starting: false,
    sessions: new Map(), // source -> session（当前正在推流的会话）
    live: new Map(), // source -> live bubble element
    messages: [],
    nextId: 1,
    elapsedMs: 0,
    startedAt: 0,
    timerId: null,
    systemStream: null, // 已选中的浏览器共享流，停止识别后仍保留
    systemLabel: "",
    sysLastActive: 0,
    prefMicDevice: "",
    prefSysDeviceName: "",
    kbFiles: [],
  };

  let bannerTimer = null;
  let duckingShown = false;

  // ---------- 小工具 ----------
  const pad = (n) => String(n).padStart(2, "0");

  function fmtClock(ts) {
    return new Date(ts).toLocaleTimeString("zh-CN", { hour12: false });
  }

  function fmtElapsed(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  }

  function isNearBottom() {
    return els.chat.scrollHeight - els.chat.scrollTop - els.chat.clientHeight < 120;
  }

  function scrollToBottom(force) {
    if (force || isNearBottom()) {
      els.chat.scrollTop = els.chat.scrollHeight;
    }
  }

  function showBanner(text, isError = false, autoHide = !isError) {
    clearTimeout(bannerTimer);
    els.bannerText.textContent = text;
    els.banner.classList.toggle("error", isError);
    els.banner.hidden = false;
    if (autoHide) {
      bannerTimer = setTimeout(() => {
        els.banner.hidden = true;
      }, 6000);
    }
  }

  function hideBanner() {
    clearTimeout(bannerTimer);
    els.banner.hidden = true;
  }

  // ---------- 识别记录与本地偏好 ----------
  function saveMessages() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ nextId: state.nextId, messages: state.messages })
      );
    } catch (_) {}
  }

  function loadMessages() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (Array.isArray(data.messages)) {
        state.messages = data.messages.filter(
          (m) => m && typeof m.text === "string" && (m.source === "system" || m.source === "mic")
        );
        state.nextId =
          Number.isInteger(data.nextId) && data.nextId > 0
            ? data.nextId
            : state.messages.reduce((mx, m) => Math.max(mx, m.id || 0), 0) + 1;
      }
    } catch (_) {}
  }

  function loadPrefs() {
    try {
      return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") || {};
    } catch (_) {
      return {};
    }
  }

  function applyPrefs() {
    const p = loadPrefs();
    if (typeof p.sysEnabled === "boolean") els.sysEnabled.checked = p.sysEnabled;
    if (typeof p.micEnabled === "boolean") els.micEnabled.checked = p.micEnabled;
    if (p.sysMode === "browser" || p.sysMode === "device") els.sysMode.value = p.sysMode;
    if (typeof p.duck === "boolean") els.duckMic.checked = p.duck;
    state.prefMicDevice = typeof p.micDevice === "string" ? p.micDevice : "";
    state.prefSysDeviceName = typeof p.sysDeviceName === "string" ? p.sysDeviceName : "";
  }

  function savePrefs() {
    try {
      const devOpt = els.sysDevice.selectedOptions && els.sysDevice.selectedOptions[0];
      localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({
          sysEnabled: els.sysEnabled.checked,
          micEnabled: els.micEnabled.checked,
          sysMode: els.sysMode.value,
          micDevice: els.micDevice.value || state.prefMicDevice || "",
          sysDeviceName: devOpt ? devOpt.textContent : state.prefSysDeviceName || "",
          duck: els.duckMic.checked,
        })
      );
    } catch (_) {}
  }

  // ---------- 消息与实时字幕 ----------
  function makeMsgEl(source, text, ts, partial) {
    const el = document.createElement("div");
    el.className = `msg ${source}${partial ? " partial" : ""}`;

    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = partial ? `${LABEL[source]} · 识别中` : `${LABEL[source]} · ${fmtClock(ts)}`;

    const bubble = document.createElement("div");
    bubble.className = "bubble";
    const span = document.createElement("span");
    span.className = "text";
    span.textContent = text;
    bubble.appendChild(span);
    if (partial) {
      const caret = document.createElement("span");
      caret.className = "caret";
      bubble.appendChild(caret);
    }

    el.append(meta, bubble);

    if (!partial && source === "system") {
      const actions = document.createElement("div");
      actions.className = "msg-actions";
      const ask = document.createElement("button");
      ask.type = "button";
      ask.className = "kb-ask";
      ask.textContent = "查知识库";
      ask.addEventListener("click", () => searchKBFor(text, ask));
      actions.appendChild(ask);
      el.appendChild(actions);
    }
    return el;
  }

  function renderAll() {
    els.messages.textContent = "";
    for (const m of state.messages) {
      els.messages.appendChild(makeMsgEl(m.source, m.text, m.ts, false));
    }
    els.emptyHint.hidden = state.messages.length > 0;
    scrollToBottom(true);
  }

  function addMessage(source, text, ts) {
    const msg = { id: state.nextId++, source, text, ts: ts || Date.now() };
    state.messages.push(msg);
    els.messages.appendChild(makeMsgEl(source, msg.text, msg.ts, false));
    els.emptyHint.hidden = true;
    saveMessages();
    scrollToBottom(true);
  }

  function setLive(source, text) {
    const clean = (text || "").trim();
    if (!clean) {
      clearLive(source);
      return;
    }
    const near = isNearBottom();
    let el = state.live.get(source);
    if (!el) {
      el = makeMsgEl(source, clean, Date.now(), true);
      state.live.set(source, el);
      // 固定顺序：系统音频在上，麦克风在下
      const order = ["system", "mic"];
      const after = order
        .slice(order.indexOf(source) + 1)
        .map((s) => state.live.get(s))
        .find(Boolean);
      if (after) {
        els.liveZone.insertBefore(el, after);
      } else {
        els.liveZone.appendChild(el);
      }
    } else {
      el.querySelector(".text").textContent = clean;
    }
    scrollToBottom(near);
  }

  function clearLive(source) {
    const el = state.live.get(source);
    if (el) {
      el.remove();
      state.live.delete(source);
    }
  }

  function setLevel(source, rms) {
    const bar = document.querySelector(`.source-item[data-source="${source}"] .level i`);
    if (!bar) return;
    const pct = rms > 0 ? Math.min(100, Math.round(Math.sqrt(rms) * 220)) : 0;
    bar.style.width = `${pct}%`;
  }

  // ---------- 自动避让：系统音频在说话时，麦克风改发静音 ----------
  function bumpSystemLevel(rms) {
    if (rms > 0 && rms >= SYS_VOICE_RMS) {
      state.sysLastActive = performance.now();
    }
  }

  function isDucking() {
    if (!els.duckMic.checked || !state.sysLastActive) return false;
    return performance.now() - state.sysLastActive < SYS_HANGOVER_MS;
  }

  function markDucking(on) {
    if (on === duckingShown) return;
    duckingShown = on;
    const item = document.querySelector('.source-item[data-source="mic"]');
    if (item) item.classList.toggle("ducked", on);
  }

  // ---------- 计时器 ----------
  function startTimer() {
    state.startedAt = Date.now();
    if (state.timerId) return;
    const tick = () => {
      els.timer.textContent = fmtElapsed(state.elapsedMs + (Date.now() - state.startedAt));
    };
    tick();
    state.timerId = setInterval(tick, 500);
  }

  function stopTimer() {
    if (state.timerId) {
      clearInterval(state.timerId);
      state.timerId = null;
    }
    if (state.startedAt) {
      state.elapsedMs += Date.now() - state.startedAt;
      state.startedAt = 0;
    }
    els.timer.textContent = fmtElapsed(state.elapsedMs);
  }

  // ---------- 界面状态 ----------
  function updateStatusPill() {
    els.statusPill.classList.remove("idle", "live", "paused");
    if (state.running) {
      els.statusPill.classList.add("live");
      els.statusText.textContent = "正在识别";
    } else if (state.messages.length || state.elapsedMs > 0) {
      els.statusPill.classList.add("paused");
      els.statusText.textContent = "已暂停";
    } else {
      els.statusPill.classList.add("idle");
      els.statusText.textContent = "未开始";
    }
  }

  function updateButton() {
    els.toggleBtn.disabled = state.starting;
    if (state.running) {
      els.toggleBtn.textContent = "停止识别";
      els.toggleBtn.classList.add("stop");
    } else {
      els.toggleBtn.textContent = state.starting ? "正在开启…" : "开启识别";
      els.toggleBtn.classList.remove("stop");
    }
  }

  function updateSourceUI() {
    const locked = state.running || state.starting;
    document.querySelectorAll(".source-item").forEach((item) => {
      const src = item.dataset.source;
      item.classList.toggle("active", state.sessions.has(src));
      item.querySelectorAll("input, select, button").forEach((el) => {
        el.disabled = locked;
      });
    });
    els.sysDevice.hidden = els.sysMode.value !== "device";
    els.pickRow.hidden = els.sysMode.value !== "browser";

    const has = !!state.systemStream;
    els.pickSystemBtn.textContent = has ? "重新选择音频来源" : "选择音频";
    els.pickSystemBtn.classList.toggle("chosen", has);
    els.systemPicked.textContent = has
      ? `已选择：${state.systemLabel}`
      : "尚未选择要共享的声音";
    els.systemPicked.title = has ? state.systemLabel : "";
    els.systemPicked.classList.toggle("chosen", has);
  }

  function syncRunState() {
    if (state.running && state.sessions.size === 0) {
      state.running = false;
      stopTimer();
    }
    updateSourceUI();
    updateStatusPill();
    updateButton();
  }

  function setBusy(busy) {
    state.starting = busy;
    updateButton();
    updateSourceUI();
  }

  // ---------- WebSocket 事件 ----------
  function bindWs(session) {
    const { ws, source } = session;

    ws.onmessage = (ev) => {
      let data;
      try {
        data = JSON.parse(ev.data);
      } catch (_) {
        return;
      }
      switch (data.type) {
        case "partial":
          setLive(source, data.text);
          break;
        case "final":
          clearLive(source);
          if (data.text && data.text.trim()) {
            addMessage(source, data.text.trim(), data.ts || Date.now());
          }
          break;
        case "level": {
          const v = Number(data.value) || 0;
          setLevel(source, v);
          if (source === "system") bumpSystemLevel(v);
          break;
        }
        case "error":
          showBanner(data.message || "识别服务出错。", true);
          break;
        default:
          break;
      }
    };

    ws.onclose = () => {
      if (state.sessions.get(source) === session) {
        state.sessions.delete(source);
        teardownSession(session);
        clearLive(source);
        setLevel(source, 0);
        if (source === "system") {
          state.sysLastActive = 0;
          markDucking(false);
        }
        syncRunState();
      }
    };
  }

  function teardownSession(session) {
    if (session.node) {
      try {
        session.node.port.onmessage = null;
        session.node.disconnect();
      } catch (_) {}
    }
    if (session.audioCtx) {
      try {
        session.audioCtx.close();
      } catch (_) {}
    }
    // 持久共享流（系统音频）不停止，方便下次直接继续
    if (!session.persistent && session.tracks) {
      for (const t of session.tracks) {
        try {
          t.stop();
        } catch (_) {}
      }
    }
  }

  function wsUrl(path) {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}${path}`;
  }

  // ---------- 浏览器采集（麦克风 / 共享系统音频） ----------
  async function attachBrowserSession(session) {
    const { source, stream } = session;
    let ws = null;
    try {
      ws = new WebSocket(wsUrl(`/ws/asr?source=${encodeURIComponent(source)}`));
      ws.binaryType = "arraybuffer";
      session.ws = ws;
      await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = () => reject(new Error("无法连接本地识别服务，请确认启动脚本仍在运行。"));
      });

      const ctx = new AudioContext({ sampleRate: 16000 });
      await ctx.resume();
      await ctx.audioWorklet.addModule("/static/pcm-worklet.js");

      const srcNode = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, "pcm-capture", {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: 1,
        channelCountMode: "explicit",
        processorOptions: { frameSize: FRAME_SAMPLES },
      });
      session.audioCtx = ctx;
      session.node = node;

      node.port.onmessage = (ev) => {
        const { pcm, rms } = ev.data;
        if (source === "system") bumpSystemLevel(rms);
        if (!session.ws || session.ws.readyState !== WebSocket.OPEN) return;

        if (source === "mic" && isDucking()) {
          // 系统音频正在出声：麦克风改发静音，既避免重复识别，也让服务端正常断句
          session.ws.send(ZERO_FRAME);
          setLevel("mic", 0);
          markDucking(true);
        } else {
          session.ws.send(pcm);
          setLevel(source, rms);
          if (source === "mic") markDucking(false);
        }
      };
      srcNode.connect(node);

      state.sessions.set(source, session);
      bindWs(session);

      if (!session.persistent && session.tracks) {
        for (const track of session.tracks) {
          track.addEventListener("ended", () => onTrackEnded(session));
        }
      }

      if (source === "system" && stream.getVideoTracks().length && els.shareVideo.srcObject !== stream) {
        els.shareVideo.srcObject = stream;
        els.shareVideo.play().catch(() => {});
      }
    } catch (err) {
      teardownSession(session);
      try {
        if (ws) ws.close();
      } catch (_) {}
      throw err;
    }
  }

  function onTrackEnded(session) {
    if (state.sessions.get(session.source) !== session) return;
    state.sessions.delete(session.source);
    try {
      if (session.ws && session.ws.readyState === WebSocket.OPEN) {
        session.ws.send(JSON.stringify({ type: "stop" }));
      }
    } catch (_) {}
    teardownSession(session);
    setLevel(session.source, 0);
    syncRunState();
    showBanner(`${LABEL[session.source]}采集已结束。`, false);
  }

  async function startMic() {
    const deviceId = els.micDevice.value;
    const audio = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    };
    if (deviceId) audio.deviceId = { exact: deviceId };
    const stream = await navigator.mediaDevices.getUserMedia({ audio });
    const session = { source: "mic", mode: "browser", stream, tracks: stream.getTracks(), persistent: false };
    await attachBrowserSession(session);
  }

  function releaseSystemStream() {
    const s = state.systemStream;
    state.systemStream = null;
    state.systemLabel = "";
    state.sysLastActive = 0;
    if (els.shareVideo.srcObject) els.shareVideo.srcObject = null;
    if (s) {
      for (const t of s.getTracks()) {
        try {
          t.stop();
        } catch (_) {}
      }
    }
  }

  async function pickSystemAudio() {
    if (state.running || state.starting) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      showBanner("当前浏览器不支持共享音频采集，请使用 Chrome。", true);
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        // 预选“整个屏幕”面板；当前页面不会出现在候选中
        video: { displaySurface: "monitor", frameRate: { ideal: 1, max: 2 } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        systemAudio: "include",
        selfBrowserSurface: "exclude",
        surfaceSwitching: "exclude",
      });
    } catch (err) {
      if (err && err.name === "NotAllowedError") {
        showBanner("已取消选择，原有音频来源保持不变。", false);
      } else {
        showBanner(`选择音频失败：${(err && err.message) || err}`, true);
      }
      return;
    }

    if (!stream.getAudioTracks().length) {
      stream.getTracks().forEach((t) => t.stop());
      showBanner(
        "没有拿到声音。请使用 Chrome 141+（macOS 14.2+），在“整个屏幕”或“窗口”面板中选择，并勾选“同时分享系统音频”；也可改用“输入设备（BlackHole 等）”。",
        true
      );
      return;
    }

    releaseSystemStream();
    state.systemStream = stream;
    const vt = stream.getVideoTracks()[0];
    const at = stream.getAudioTracks()[0];
    state.systemLabel = (vt && vt.label) || (at && at.label) || "共享音频";

    // 挂到隐藏的 video 上维持共享会话（画面不使用、不处理）
    els.shareVideo.srcObject = stream;
    els.shareVideo.play().catch(() => {});
    stream.getTracks().forEach((t) => t.addEventListener("ended", onSystemTrackEnded));

    updateSourceUI();
    hideBanner();
    showBanner(`已选择音频来源「${state.systemLabel}」，点「开启识别」开始。`, false);
  }

  function onSystemTrackEnded() {
    const s = state.systemStream;
    if (!s) return;
    if (s.getTracks().some((t) => t.readyState === "live")) return;

    // 用户通过 Chrome 的“停止共享”结束了共享
    state.systemStream = null;
    state.systemLabel = "";
    state.sysLastActive = 0;
    if (els.shareVideo.srcObject) els.shareVideo.srcObject = null;

    const session = state.sessions.get("system");
    if (session) {
      state.sessions.delete("system");
      try {
        if (session.ws && session.ws.readyState === WebSocket.OPEN) {
          session.ws.send(JSON.stringify({ type: "stop" }));
        }
      } catch (_) {}
      teardownSession(session);
      clearLive("system");
      setLevel("system", 0);
      markDucking(false);
      syncRunState();
    }
    updateSourceUI();
    showBanner("系统音频共享已结束，如需继续请重新点击「选择音频」。", false);
  }

  async function startSystemFromStream() {
    const stream = state.systemStream;
    if (!stream) throw new Error("尚未选择音频来源");
    if (!stream.getTracks().some((t) => t.readyState === "live")) {
      releaseSystemStream();
      updateSourceUI();
      throw new Error("之前的共享已结束，请重新点击「选择音频」。");
    }
    if (els.shareVideo.srcObject !== stream) {
      els.shareVideo.srcObject = stream;
      els.shareVideo.play().catch(() => {});
    }
    const session = {
      source: "system",
      mode: "browser",
      stream,
      tracks: stream.getTracks(),
      persistent: true,
    };
    await attachBrowserSession(session);
  }

  // ---------- 服务端设备采集（BlackHole 等） ----------
  async function startDeviceSource() {
    const idx = els.sysDevice.value;
    if (idx === "") {
      throw new Error("没有可用的输入设备。请先安装 BlackHole 虚拟声卡，或改用共享系统音频方式。");
    }
    const ws = new WebSocket(
      wsUrl(`/ws/device?source=system&device=${encodeURIComponent(idx)}`)
    );
    ws.binaryType = "arraybuffer";
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("连接本地识别服务超时。"));
        }
      }, 5000);
      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error("无法连接本地识别服务，请确认启动脚本仍在运行。"));
      };
    });
    const session = { source: "system", mode: "device", ws, persistent: true };
    state.sessions.set("system", session);
    bindWs(session);
  }

  // ---------- 设备枚举 ----------
  async function refreshMicDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === "audioinput");
      const want = state.prefMicDevice || els.micDevice.value;
      els.micDevice.textContent = "";
      const def = document.createElement("option");
      def.value = "";
      def.textContent = "系统默认麦克风";
      els.micDevice.appendChild(def);
      inputs.forEach((d, i) => {
        const o = document.createElement("option");
        o.value = d.deviceId;
        o.textContent = d.label || `麦克风 ${i + 1}`;
        els.micDevice.appendChild(o);
      });
      if (want && [...els.micDevice.options].some((o) => o.value === want)) {
        els.micDevice.value = want;
      }
    } catch (_) {}
  }

  async function refreshSysDevices() {
    const sel = els.sysDevice;
    sel.textContent = "";
    try {
      const res = await fetch("/api/devices");
      const data = await res.json();
      const devices = data.devices || [];
      devices.forEach((d) => {
        const o = document.createElement("option");
        o.value = String(d.index);
        o.textContent = `${d.name}${d.default ? "（系统默认）" : ""}`;
        sel.appendChild(o);
      });
      if (!devices.length) {
        const o = document.createElement("option");
        o.value = "";
        o.textContent = "未发现输入设备";
        sel.appendChild(o);
        return;
      }
      const want = state.prefSysDeviceName;
      const saved =
        (want && devices.find((d) => `${d.name}${d.default ? "（系统默认）" : ""}` === want)) ||
        (want && devices.find((d) => d.name === want)) ||
        null;
      const preferred = saved || devices.find((d) => /blackhole/i.test(d.name)) || devices[0];
      sel.value = String(preferred.index);
    } catch (_) {
      const o = document.createElement("option");
      o.value = "";
      o.textContent = "设备列表获取失败";
      sel.appendChild(o);
    }
  }

  // ---------- 启停 ----------
  async function startAll() {
    const sysOn = els.sysEnabled.checked;
    const micOn = els.micEnabled.checked;
    if (!sysOn && !micOn) {
      showBanner("请至少勾选一个声音来源。", true);
      return;
    }
    const sysBrowser = sysOn && els.sysMode.value === "browser";
    const sysDevice = sysOn && els.sysMode.value === "device";

    if (sysBrowser && !state.systemStream) {
      showBanner("请先点击「选择音频」选择要共享的声音来源，再点「开启识别」。", true);
      els.pickSystemBtn.classList.add("attention");
      setTimeout(() => els.pickSystemBtn.classList.remove("attention"), 1800);
      return;
    }

    hideBanner();
    setBusy(true);
    const errors = [];
    let started = 0;

    if (sysBrowser) {
      try {
        await startSystemFromStream();
        started++;
      } catch (err) {
        errors.push(`系统音频：${err && err.message ? err.message : err}`);
      }
    }

    if (micOn) {
      try {
        await startMic();
        started++;
      } catch (err) {
        errors.push(`麦克风：${micErrorText(err)}`);
      }
    }

    if (sysDevice) {
      try {
        await startDeviceSource();
        started++;
      } catch (err) {
        errors.push(`系统音频：${err && err.message ? err.message : err}`);
      }
    }

    setBusy(false);

    if (!started) {
      if (errors.length) showBanner(errors.join(" "), true);
      return;
    }
    if (errors.length) showBanner(errors.join(" "), true);

    state.running = true;
    startTimer();
    refreshMicDevices();
    updateSourceUI();
    updateStatusPill();
    updateButton();
    els.emptyHint.hidden = true;
  }

  async function stopAll() {
    if (!state.running) return;
    state.running = false;
    stopTimer();
    const sessions = [...state.sessions.values()];
    state.sessions.clear();

    for (const session of sessions) {
      teardownSession(session);
      setLevel(session.source, 0);
      if (session.source === "system") state.sysLastActive = 0;
      try {
        if (session.ws && session.ws.readyState === WebSocket.OPEN) {
          session.ws.send(JSON.stringify({ type: "stop" }));
          const ws = session.ws;
          // 给服务端一点时间把最后半句封存并发回来
          setTimeout(() => {
            try {
              if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close();
              }
            } catch (_) {}
          }, 2500);
        } else if (session.ws) {
          session.ws.close();
        }
      } catch (_) {}
    }

    markDucking(false);
    updateSourceUI();
    updateStatusPill();
    updateButton();
  }

  function micErrorText(err) {
    if (!err) return "未知错误";
    switch (err.name) {
      case "NotAllowedError":
        return "麦克风权限被拒绝，请在浏览器地址栏允许麦克风后重试。";
      case "NotFoundError":
        return "未找到可用的麦克风。";
      case "NotReadableError":
        return "麦克风被其他程序占用或读取失败。";
      default:
        return err.message || String(err);
    }
  }

  // ---------- 导出 / 清空 ----------
  function exportTxt() {
    if (!state.messages.length) {
      showBanner("还没有可导出的内容。");
      return;
    }
    const lines = state.messages.map(
      (m) => `[${fmtClock(m.ts)}] ${LABEL[m.source]}：${m.text}`
    );
    const now = new Date();
    const head = `面试记录 · ${now.toLocaleString("zh-CN", { hour12: false })}`;
    const blob = new Blob([`${head}\n\n${lines.join("\n")}\n`], {
      type: "text/plain;charset=utf-8",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `面试记录-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function clearAll() {
    if (!state.messages.length) return;
    if (!confirm("清空所有识别记录？此操作不可恢复。")) return;
    state.messages = [];
    state.nextId = 1;
    els.messages.textContent = "";
    els.emptyHint.hidden = false;
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch (_) {}
    if (!state.running) {
      state.elapsedMs = 0;
      els.timer.textContent = "00:00";
    }
    updateStatusPill();
  }

  async function fetchStatus() {
    try {
      const res = await fetch("/api/status");
      const data = await res.json();
      if (!data.model_ready) {
        showBanner(`模型未就绪：${data.message || "请先运行 start.sh 完成下载。"}`, true);
      }
    } catch (_) {
      showBanner("无法连接本地识别服务。", true);
    }
  }

  // ---------- 知识库 ----------
  function renderKBFiles() {
    els.kbFiles.textContent = "";
    if (!state.kbFiles.length) {
      const d = document.createElement("div");
      d.className = "kb-files-empty";
      d.textContent = "还没有资料，点击右上角「上传 .txt」添加笔记。";
      els.kbFiles.appendChild(d);
      return;
    }
    for (const f of state.kbFiles) {
      const row = document.createElement("div");
      row.className = "kb-file";
      const name = document.createElement("span");
      name.className = "kb-file-name";
      name.textContent = f.name;
      name.title = f.name;
      const meta = document.createElement("span");
      meta.className = "kb-file-meta";
      meta.textContent = `${f.chunks} 段`;
      const del = document.createElement("button");
      del.type = "button";
      del.className = "kb-file-del";
      del.textContent = "×";
      del.title = "从知识库移除";
      del.addEventListener("click", () => deleteKB(f.name));
      row.append(name, meta, del);
      els.kbFiles.appendChild(row);
    }
  }

  async function loadKB() {
    try {
      const res = await fetch("/api/kb");
      if (!res.ok) throw new Error("bad status");
      const data = await res.json();
      state.kbFiles = data.files || [];
      renderKBFiles();
    } catch (_) {
      els.kbFiles.textContent = "";
      const d = document.createElement("div");
      d.className = "kb-error";
      d.textContent = "知识库服务不可用：请重启服务（./stop.sh 后再 ./start.sh）。";
      els.kbFiles.appendChild(d);
    }
  }

  async function uploadKB(fileList) {
    const files = [...fileList];
    for (const f of files) {
      if (!/\.txt$/i.test(f.name)) {
        showBanner(`只支持 .txt 文件：${f.name}`, true);
        continue;
      }
      try {
        const res = await fetch(`/api/kb/upload?name=${encodeURIComponent(f.name)}`, {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: f,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          showBanner(`上传失败（${f.name}）：${data.error || res.status}`, true);
          continue;
        }
        state.kbFiles = data.files || [];
        renderKBFiles();
        showBanner(`已加入知识库：${f.name}（${data.added ? data.added.chunks : "?"} 段）`, false);
      } catch (_) {
        showBanner(`上传失败：${f.name}（请确认服务仍在运行）`, true);
      }
    }
    els.kbFile.value = "";
  }

  async function deleteKB(name) {
    if (!confirm(`从知识库移除「${name}」？`)) return;
    try {
      const res = await fetch(`/api/kb/file?name=${encodeURIComponent(name)}`, {
        method: "DELETE",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showBanner(`删除失败：${data.error || name}`, true);
        return;
      }
      state.kbFiles = data.files || [];
      renderKBFiles();
    } catch (_) {
      showBanner("删除失败，请确认服务仍在运行。", true);
    }
  }

  function resetKBResults() {
    els.kbResultsHead.hidden = true;
    els.kbQueryLabel.textContent = "";
    els.kbResults.textContent = "";
    const d = document.createElement("div");
    d.className = "kb-empty";
    d.textContent = "上传 .txt 笔记后，点击面试官消息下方的「查知识库」即可在此显示匹配内容。";
    els.kbResults.appendChild(d);
  }

  function appendHighlighted(container, text, terms) {
    const clean = [...new Set((terms || []).filter((t) => typeof t === "string" && t.length >= 2))]
      .sort((a, b) => b.length - a.length);
    if (!clean.length) {
      container.textContent = text;
      return;
    }
    const alts = clean.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    const re = new RegExp(alts, "gi");
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!m[0].length) {
        re.lastIndex++;
        continue;
      }
      if (m.index > last) {
        container.appendChild(document.createTextNode(text.slice(last, m.index)));
      }
      const mark = document.createElement("mark");
      mark.textContent = m[0];
      container.appendChild(mark);
      last = m.index + m[0].length;
    }
    if (last < text.length) {
      container.appendChild(document.createTextNode(text.slice(last)));
    }
  }

  function renderKBResults(data) {
    els.kbResults.textContent = "";
    const keywords = data.keywords || [];
    const results = data.results || [];
    els.kbResultsHead.hidden = false;
    els.kbQueryLabel.textContent = keywords.length
      ? `关键词：${keywords.join("、")}`
      : "未提取到关键词";
    els.kbQueryLabel.title = els.kbQueryLabel.textContent;

    if (!results.length) {
      const d = document.createElement("div");
      d.className = "kb-empty";
      d.textContent = state.kbFiles.length
        ? "知识库里没有找到匹配的内容。"
        : "知识库还是空的，先点右上角「上传 .txt」添加资料。";
      els.kbResults.appendChild(d);
      return;
    }

    for (const r of results) {
      const card = document.createElement("div");
      card.className = "kb-card";
      const meta = document.createElement("div");
      meta.className = "kb-card-meta";
      meta.textContent = `${r.file} · 第 ${r.index} 段`;
      const body = document.createElement("div");
      body.className = "kb-card-text";
      appendHighlighted(
        body,
        r.text,
        r.matched && r.matched.length ? r.matched : keywords
      );
      card.append(meta, body);
      els.kbResults.appendChild(card);
    }
    els.kbResults.scrollTop = 0;
  }

  async function searchKBFor(query, btn) {
    if (btn) {
      btn.disabled = true;
      btn.textContent = "检索中…";
    }
    els.kbResultsHead.hidden = false;
    els.kbQueryLabel.textContent = "检索中…";
    els.kbResults.textContent = "";
    const loading = document.createElement("div");
    loading.className = "kb-empty";
    loading.textContent = "正在检索…";
    els.kbResults.appendChild(loading);

    try {
      const res = await fetch("/api/kb/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, k: 4 }),
      });
      if (!res.ok) throw new Error("bad status");
      const data = await res.json();
      renderKBResults(data);
    } catch (_) {
      els.kbQueryLabel.textContent = "检索失败";
      els.kbResults.textContent = "";
      const d = document.createElement("div");
      d.className = "kb-empty";
      d.textContent = "检索失败：请确认服务已用最新代码重启（./stop.sh 后再 ./start.sh）。";
      els.kbResults.appendChild(d);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "查知识库";
      }
    }
  }

  // ---------- 事件绑定 ----------
  function bindUI() {
    els.toggleBtn.addEventListener("click", () => {
      if (state.starting) return;
      if (state.running) {
        stopAll();
      } else {
        startAll();
      }
    });

    els.pickSystemBtn.addEventListener("click", pickSystemAudio);

    els.clearBtn.addEventListener("click", clearAll);
    els.exportBtn.addEventListener("click", exportTxt);
    els.bannerClose.addEventListener("click", hideBanner);

    els.sysMode.addEventListener("change", () => {
      updateSourceUI();
      savePrefs();
      if (els.sysMode.value === "device") refreshSysDevices();
    });

    els.sysDevice.addEventListener("change", () => {
      const opt = els.sysDevice.selectedOptions[0];
      state.prefSysDeviceName = opt ? opt.textContent : "";
      savePrefs();
    });

    els.micDevice.addEventListener("change", () => {
      state.prefMicDevice = els.micDevice.value;
      savePrefs();
    });

    els.sysEnabled.addEventListener("change", () => {
      updateSourceUI();
      savePrefs();
    });

    els.micEnabled.addEventListener("change", () => {
      updateSourceUI();
      savePrefs();
    });

    els.duckMic.addEventListener("change", () => {
      if (!els.duckMic.checked) markDucking(false);
      savePrefs();
    });

    els.kbFile.addEventListener("change", () => {
      if (els.kbFile.files && els.kbFile.files.length) uploadKB(els.kbFile.files);
    });
    els.kbClearResults.addEventListener("click", resetKBResults);

    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener("devicechange", refreshMicDevices);
    }
  }

  async function init() {
    loadMessages();
    applyPrefs();
    renderAll();
    bindUI();
    updateSourceUI();
    updateStatusPill();
    updateButton();
    refreshMicDevices();
    if (els.sysMode.value === "device") refreshSysDevices();
    resetKBResults();
    loadKB();
    fetchStatus();
  }

  init();
})();
