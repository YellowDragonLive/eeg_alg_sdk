// WebSocket 客户端（自动重连 + 事件分发）
import { toast } from "./state.js";

const WS_URL = "ws://127.0.0.1:9090";
let ws = null;
const listeners = {};

export function onWsEvent(type, fn) {
  if (!listeners[type]) listeners[type] = [];
  listeners[type].push(fn);
}

function emit(type, payload) {
  (listeners[type] || []).forEach((fn) => {
    try { fn(payload); } catch (e) { console.error("WS handler error:", type, e); }
  });
}

export function sendCmd(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    toast("本地蓝牙服务未连接，请检查后端窗口");
    return false;
  }
  ws.send(JSON.stringify(obj));
  return true;
}

export function connectWS() {
  ws = new WebSocket(WS_URL);
  ws.onopen = () => emit("_open", {});
  ws.onclose = () => {
    emit("_close", {});
    setTimeout(connectWS, 2000);
  };
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type) emit(msg.type, msg);
    } catch (e) {
      console.error("Invalid WS JSON:", e);
    }
  };
}
