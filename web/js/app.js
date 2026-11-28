// 应用总控入口：4 栏精简导航（个人校准 / 统一训练台 / 脑电森林与对比 / 实时信号监控）
import { $, appState, toast } from "./state.js";
import { connectWS, sendCmd, onWsEvent } from "./ws.js";
import { initCalibration, renderProfileSummary, onCalibrationWindow, onEoecSaved } from "./calibration.js";
import { onEngineWindow, receiveGhostSession } from "./engine.js";
import { initTrainView, pushTrainWave, drawTrainFrames, resizeTrainCanvases, populateGhostOptions, setGhostTargetFromForest } from "./trainView.js";
import { initForestView, renderForestSessions, onForestSessionDetail } from "./forestView.js";
import { initMonitor, pushWave, onMonitorWindow, drawOscilloscope, resizeMonitorCanvas } from "./monitor.js";

function switchTab(name) {
  appState.activeTab = name;
  ["Calib", "Train", "Forest", "Monitor"].forEach((k) => {
    const active = k === name;
    $("tabBtn" + k).classList.toggle("active", active);
    $("view" + k).classList.toggle("hidden", !active);
  });
  if (name === "Forest") sendCmd({ cmd: "list_sessions" });
  if (name === "Calib") sendCmd({ cmd: "get_profile", subject_id: appState.subjectId });
  resizeTrainCanvases();
  resizeMonitorCanvas();
}

function renderLoop(ts) {
  drawTrainFrames(ts);
  drawOscilloscope();
  requestAnimationFrame(renderLoop);
}

function bindGlobalEvents() {
  ["Calib", "Train", "Forest", "Monitor"].forEach((k) => {
    $("tabBtn" + k).addEventListener("click", () => switchTab(k));
  });

  $("inputSn").addEventListener("input", () => {
    $("btnAutoConnect").textContent = `一键连接 ${$("inputSn").value.trim() || "2992"}`;
  });
  $("btnScan").addEventListener("click", () => {
    toast("正在扫描蓝牙 (5秒)...");
    sendCmd({ cmd: "scan", sn: $("inputSn").value.trim(), timeout: 5.0 });
  });
  $("btnAutoConnect").addEventListener("click", () => {
    const sn = $("inputSn").value.trim() || "2992";
    toast(`正在扫描并连接 SN ${sn}...`);
    sendCmd({ cmd: "auto_connect", sn, is_ks1092: $("chkKs1092").checked });
  });
  $("btnConnect").addEventListener("click", () => {
    const d = appState.scannedDevices[parseInt($("selDevice").value, 10)];
    if (!d) { toast("请先选择设备"); return; }
    sendCmd({ cmd: "connect", address: d.address, name: d.name, device_type: d.device_type, is_ks1092: $("chkKs1092").checked });
  });
  $("btnDisconnect").addEventListener("click", () => sendCmd({ cmd: "disconnect" }));

  onWsEvent("_open", () => {
    appState.wsConnected = true;
    $("wsDot").className = "w-2.5 h-2.5 rounded-full bg-emerald-400 shadow-[0_0_10px_#34d399]";
    $("statusText").textContent = "已连接本地服务 · 可一键连接 SN 2992 开始训练";
    sendCmd({ cmd: "get_profile", subject_id: appState.subjectId });
    sendCmd({ cmd: "list_sessions" });
  });
  onWsEvent("_close", () => {
    appState.wsConnected = false;
    $("wsDot").className = "w-2.5 h-2.5 rounded-full bg-rose-400";
    $("statusText").textContent = "与本地服务断开，2 秒后自动重连...";
  });
  onWsEvent("hello", (msg) => {
    $("engineBadge").textContent = `引擎: ${msg.engine}`;
    if (msg.default_sn) {
      $("inputSn").value = msg.default_sn;
      $("btnAutoConnect").textContent = `一键连接 ${msg.default_sn}`;
    }
  });
  onWsEvent("scan_result", (msg) => {
    appState.scannedDevices = msg.devices || [];
    const sel = $("selDevice");
    sel.innerHTML = "";
    if (!appState.scannedDevices.length) {
      sel.innerHTML = '<option value="">未扫描到 Dbay 设备</option>';
      toast("未扫描到广播设备");
    } else {
      appState.scannedDevices.forEach((d, idx) => {
        const o = document.createElement("option");
        o.value = String(idx);
        o.textContent = `${d.matched ? "★ " : ""}${d.name} [${d.address}] (${d.rssi} dBm)`;
        sel.appendChild(o);
      });
      toast(`发现 ${appState.scannedDevices.length} 台设备`);
    }
  });
  onWsEvent("status", (msg) => {
    appState.deviceConnected = Boolean(msg.connected);
    appState.deviceInfo = msg.device || null;
    $("statusText").textContent = msg.message || (msg.connected ? "头环已连接" : "头环未连接");
    toast(msg.message || "");
  });
  onWsEvent("error", (msg) => toast("错误: " + msg.message));
  onWsEvent("profile_data", (msg) => renderProfileSummary(msg.profile));
  onWsEvent("eoec_saved", (msg) => onEoecSaved(msg));
  onWsEvent("session_saved", (msg) => toast(`专属植株已种入脑电森林 (${msg.id})`));
  onWsEvent("session_list", (msg) => {
    renderForestSessions(msg.sessions);
    populateGhostOptions(msg.sessions);
  });
  onWsEvent("session_detail", (msg) => {
    receiveGhostSession(msg.session);
    onForestSessionDetail(msg.session);
  });
  onWsEvent("eeg_packet", (msg) => {
    if (msg.wave) {
      pushWave(msg.wave.af7, msg.wave.af8);
      pushTrainWave(msg.wave.af7, msg.wave.af8);
    }
    if (msg.window) {
      onMonitorWindow(msg.window);
      onCalibrationWindow(msg.window);
      onEngineWindow(msg.window);
    }
  });
}

window.addEventListener("resize", () => {
  resizeTrainCanvases();
  resizeMonitorCanvas();
});

window.addEventListener("load", () => {
  initCalibration();
  initTrainView();
  initForestView((sid) => {
    setGhostTargetFromForest(sid);
    switchTab("Train");
  });
  initMonitor();
  bindGlobalEvents();
  switchTab("Train");
  requestAnimationFrame(renderLoop);
  connectWS();
});
