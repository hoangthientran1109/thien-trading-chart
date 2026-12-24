/* Thien Trading · đồng bộ bản vẽ / cảnh báo / cài đặt RSI qua Firebase (Auth email+mật khẩu + Firestore) */
/* Chỉ chart chính đồng bộ cloud. Các tab tài sản (?tab=) và chart 2 (?pane=2) chạy trong iframe và có dữ liệu riêng nên không đẩy lên cloud. */
if (!/[?&](tab|pane)=/.test(location.search)) (() => {
const CFG = window.THIEN_FIREBASE || {};
const FB_VER = "12.11.0";
const configured = !!(CFG.apiKey && CFG.projectId && CFG.authDomain);
const $ = id => document.getElementById(id);
const META_KEY = "thien.sync.meta", DEV_KEY = "thien.sync.device";

/* ---------- local meta ---------- */
let meta = { rev: "", pending: "", dirty: false };
try { Object.assign(meta, JSON.parse(localStorage.getItem(META_KEY) || "{}")); } catch {}
const saveMeta = () => { try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch {} };

/* ---------- state ---------- */
let sdk = null, auth = null, db = null, user = null, docRef = null, unsub = null;
let lastSig = "", sigTimer = 0, uploadTimer = 0, applying = false, lastSyncAt = 0;
let status = configured ? "signedout" : "off", statusMsg = "";

/* ---------- what gets synced ---------- */
const STRIP = ["x1", "y1", "x2", "y2", "points", "hidden", "_index", "preview"];
function cleanDrawing(d) {
  const c = {};
  const hasAnchors = d.anchorPoints && d.anchorPoints.length;
  for (const k in d) { if (hasAnchors && STRIP.includes(k)) continue; if (k === "preview" || k === "hidden" || k === "_index") continue; c[k] = d[k]; }
  return c;
}
function buildPayload() {
  return JSON.stringify({
    v: 1,
    drawings: drawings.filter(d => !d.preview).map(cleanDrawing),
    drawingDefaults, thien, colors, rsiColors, alerts, cts, vwap, ema1, ema2, base1, base2, adx, tfFav,
    tabs: (window.nsTabsApi ? window.nsTabsApi.snapshot() : undefined)
  });
}
const localHasData = () => (drawings || []).some(d => !d.preview) || (alerts || []).length > 0 || (window.nsTabsApi?.snapshot().order.length || 0) > 1;

/* ---------- UI ---------- */
const css = document.createElement("style");
css.textContent = `
#syncBtn{position:relative}
#syncBtn .sync-dot{position:absolute;right:5px;top:6px;width:8px;height:8px;border-radius:50%;background:#6b7588;border:1.5px solid #111722}
#syncBtn[data-s=ok] .sync-dot{background:#18b694}#syncBtn[data-s=syncing] .sync-dot{background:#efa942}#syncBtn[data-s=error] .sync-dot{background:#e54861}
.sync-back{position:fixed;inset:0;z-index:600;display:none;align-items:center;justify-content:center;background:#05080dcc;padding:max(12px,env(safe-area-inset-top)) 12px max(12px,env(safe-area-inset-bottom))}
.sync-back.open{display:flex}
.sync-card{width:min(380px,100%);max-height:100%;overflow:auto;background:#151d2a;border:1px solid #344055;border-radius:14px;padding:18px;color:#d9dee8;font:14px Manrope,system-ui,sans-serif;box-shadow:0 18px 70px #000a;-webkit-user-select:text;user-select:text}
.sync-card h3{margin:0 0 4px;font-size:16px;font-weight:800}.sync-card p{margin:6px 0;color:#9ba6b8;font-size:13px;line-height:1.45}
.sync-card input{display:block;width:100%;height:44px;margin:8px 0 0;padding:0 12px;background:#0f1520;border:1px solid #2c384c;border-radius:9px;color:#e6ebf5;font-size:16px;outline:none}
.sync-card input:focus{border-color:#557ce5}
.sync-row{display:flex;gap:8px;margin-top:12px}.sync-row button{flex:1;height:44px;border-radius:9px;border:1px solid #35445b;background:#202b3b;color:#dce6ff;font-weight:700;font-size:14px}
.sync-row button.primary{background:#2f6bff;border-color:#2f6bff;color:#fff}.sync-row button:disabled{opacity:.5}
.sync-msg{min-height:18px;margin-top:10px;font-size:13px}.sync-msg.err{color:#ff7a8d}.sync-msg.ok{color:#4fd1b0}
.sync-x{float:right;background:none;border:0;color:#8b97a8;font-size:24px;line-height:1;padding:0 4px}
.sync-email{color:#e6ebf5;font-weight:700;word-break:break-all}
`;
document.head.appendChild(css);

const btn = document.createElement("button");
btn.className = "icon-button"; btn.id = "syncBtn"; btn.type = "button"; btn.title = "Đồng bộ đám mây";
btn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 9.5a4 4 0 0 1-.5 8z"/></svg><i class="sync-dot"></i>';
const anchor = $("alertBtn"); if (anchor) anchor.after(btn); else document.querySelector(".topbar").appendChild(btn);

const back = document.createElement("div");
back.className = "sync-back";
back.innerHTML = '<div class="sync-card" role="dialog" aria-label="Đồng bộ đám mây"><button class="sync-x" type="button" aria-label="Đóng">×</button><div id="syncBody"></div></div>';
document.body.appendChild(back);
back.addEventListener("pointerdown", e => { if (e.target === back) closeModal(); });
back.querySelector(".sync-x").onclick = closeModal;
btn.onclick = () => { back.classList.add("open"); renderModal(); };
function closeModal() { back.classList.remove("open"); }

function setStatus(s, msg = "") { status = s; statusMsg = msg; btn.dataset.s = s; if (back.classList.contains("open")) renderModal(); }
const fmtTime = t => new Date(t).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function errText(e) {
  const c = (e && (e.code || e.message)) || "";
  if (/invalid-credential|wrong-password|user-not-found|invalid-login/.test(c)) return "Sai email hoặc mật khẩu.";
  if (/email-already-in-use/.test(c)) return "Email này đã có tài khoản, bấm Đăng nhập.";
  if (/weak-password/.test(c)) return "Mật khẩu quá yếu (tối thiểu 6 ký tự).";
  if (/invalid-email/.test(c)) return "Email không hợp lệ.";
  if (/operation-not-allowed|admin-restricted/.test(c)) return "Chưa bật Email/Password trong Firebase Authentication (hoặc đã tắt đăng ký mới).";
  if (/network|unavailable|offline/.test(c)) return "Không có mạng hoặc không kết nối được Firebase.";
  if (/permission-denied/.test(c)) return "Bị chặn bởi Firestore Rules — kiểm tra lại phần Rules.";
  if (/too-many-requests/.test(c)) return "Thử quá nhiều lần, đợi vài phút rồi thử lại.";
  return "Lỗi: " + c;
}

function renderModal() {
  const body = $("syncBody"); if (!body) return;
  if (!configured) {
    body.innerHTML = '<h3>Đồng bộ đám mây</h3><p>Chưa cấu hình Firebase. Mở file <b>firebase-config.js</b> trong repo GitHub và dán <b>firebaseConfig</b> vào.</p>';
    return;
  }
  if (!user) {
    const keep = { e: ($("syncEmail") || {}).value || "", p: ($("syncPass") || {}).value || "" };
    body.innerHTML = '<h3>Đồng bộ đám mây</h3><p>Đăng nhập để bản vẽ, cảnh báo và cài đặt chỉ báo hiện giống nhau trên PC và điện thoại.</p>' +
      '<input id="syncEmail" type="email" inputmode="email" autocomplete="username" autocapitalize="off" placeholder="Email">' +
      '<input id="syncPass" type="password" autocomplete="current-password" placeholder="Mật khẩu (≥ 6 ký tự)">' +
      '<div class="sync-row"><button id="syncLogin" class="primary" type="button">Đăng nhập</button><button id="syncSignup" type="button">Tạo tài khoản</button></div>' +
      '<div class="sync-msg ' + (status === "error" ? "err" : "") + '" id="syncMsg">' + esc(statusMsg) + '</div>';
    $("syncEmail").value = keep.e; $("syncPass").value = keep.p;
    const go = async fn => {
      const em = $("syncEmail").value.trim(), pw = $("syncPass").value;
      if (!em || !pw) { $("syncMsg").className = "sync-msg err"; $("syncMsg").textContent = "Nhập email và mật khẩu."; return; }
      $("syncLogin").disabled = $("syncSignup").disabled = true;
      try { await fn(auth, em, pw); } catch (e) { setStatus("error", errText(e)); }
    };
    $("syncLogin").onclick = () => go(sdk.signInWithEmailAndPassword);
    $("syncSignup").onclick = () => go(sdk.createUserWithEmailAndPassword);
    return;
  }
  const line = status === "error" ? '<div class="sync-msg err">' + esc(statusMsg) + '</div>'
    : status === "syncing" ? '<div class="sync-msg">Đang đồng bộ…</div>'
    : '<div class="sync-msg ok">' + (lastSyncAt ? "Đã đồng bộ lúc " + fmtTime(lastSyncAt) : "Đã kết nối") + '</div>';
  body.innerHTML = '<h3>Đồng bộ đám mây</h3><p>Đang đăng nhập:<br><span class="sync-email">' + esc(user.email || "") + '</span></p>' +
    '<p>Được đồng bộ: bản vẽ, cảnh báo giá, cài đặt Thien RSI, CTS, EMA, VWAP, ADX, màu sắc và danh sách khung thời gian yêu thích và các tab tài sản (tên, thứ tự, nét vẽ, chỉ báo, cảnh báo của từng tab). Mã/khung giờ đang xem ở mỗi tab và mức zoom thì mỗi máy giữ riêng.</p>' + line +
    '<div class="sync-row"><button id="syncNow" class="primary" type="button">Đồng bộ ngay</button><button id="syncOut" type="button">Đăng xuất</button></div>';
  $("syncNow").onclick = () => reconcile(true);
  $("syncOut").onclick = async () => { try { await sdk.signOut(auth); } catch (e) { setStatus("error", errText(e)); } };
}

/* ---------- applying remote data ---------- */
function applyRemote(d) {
  if (typeof dragMode !== "undefined" && (dragMode || drawingStart) || window.nsTabsApi?.busy?.()) { setTimeout(() => applyRemote(d), 800); return; }
  applying = true;
  try {
    const s = JSON.parse(d.payload);
    if (Array.isArray(s.drawings)) {
      drawings = s.drawings.filter(x => x && !["longPosition", "shortPosition"].includes(x.type)).map(x => Object.assign({ x1: 0, y1: 0, x2: 0, y2: 0 }, x));
      drawings.forEach(x => { if (x.type === "path") x.type = "brush"; });
    }
    if (s.drawingDefaults && typeof s.drawingDefaults === "object") drawingDefaults = s.drawingDefaults;
    Object.assign(thien, s.thien || {}); Object.assign(colors, s.colors || {}); Object.assign(rsiColors, s.rsiColors || {});
    if (s.cts && typeof s.cts === "object") Object.assign(cts, s.cts);
    if (s.vwap && typeof s.vwap === "object") { Object.assign(vwap, s.vwap); if (vwap.anchor !== "W") vwap.anchor = "D"; }
    if (s.ema1 && typeof s.ema1 === "object") Object.assign(ema1, s.ema1);
    if (s.ema2 && typeof s.ema2 === "object") Object.assign(ema2, s.ema2);
    if (s.base1 && typeof s.base1 === "object") Object.assign(base1, s.base1);
    if (s.base2 && typeof s.base2 === "object") Object.assign(base2, s.base2);
    if (s.adx && typeof s.adx === "object") Object.assign(adx, s.adx);
    if (Array.isArray(s.tfFav)) { tfFav = s.tfFav.filter(n => timeframeDefs.some(f => f.name === n)); try { tfSaveFav(); renderTimeframeMenu(); } catch {} }
    if (Array.isArray(s.alerts)) alerts = s.alerts;
    selectedDrawing = -1;
    if (s.tabs && window.nsTabsApi) { try { window.nsTabsApi.apply(s.tabs); } catch (e) { console.warn("tabs apply failed", e); } }
    applyColors();
    $("indicatorsBtn").classList.toggle("active", thien.enabled);
    $("ctsBtn").classList.toggle("active", cts.enabled !== false);
    updateIndBtns();
    persist(); saveAlerts();
    try { renderPanel(); } catch {}
    scheduleDraw();
    meta.rev = d.rev; meta.pending = ""; meta.dirty = false; saveMeta();
    lastSig = buildPayload(); lastSyncAt = Date.now();
    setStatus("ok");
  } catch (e) { setStatus("error", "Dữ liệu cloud không đọc được: " + (e.message || e)); }
  finally { applying = false; }
}

/* ---------- uploading ---------- */
async function upload() {
  if (!user || !docRef) return;
  const payload = buildPayload();
  if (payload.length > 900000) { setStatus("error", "Dữ liệu quá lớn (>900KB), hãy xóa bớt bản vẽ nét tay."); return; }
  const rev = (localStorage.getItem(DEV_KEY) || "dev") + "-" + Date.now().toString(36);
  meta.pending = rev; saveMeta();
  setStatus("syncing");
  try {
    await Promise.race([
      sdk.setDoc(docRef, { v: 1, rev, updatedAt: Date.now(), payload }),
      new Promise((_, rej) => setTimeout(() => rej({ code: "offline-timeout" }), 12000))
    ]);
    meta.rev = rev; meta.pending = ""; meta.dirty = lastSig !== payload; saveMeta();
    lastSyncAt = Date.now(); setStatus("ok");
  } catch (e) { setStatus("error", errText(e)); }
}

function noteLocalChange() {
  if (applying || sigTimer) return;
  sigTimer = setTimeout(() => {
    sigTimer = 0;
    const sig = buildPayload();
    if (sig === lastSig) return;
    lastSig = sig; meta.dirty = true; saveMeta();
    if (user && docRef) { clearTimeout(uploadTimer); uploadTimer = setTimeout(() => { uploadTimer = 0; upload(); }, 1200); setStatus("syncing"); }
  }, 400);
}

/* ---------- reconcile with cloud ---------- */
async function reconcile(manual) {
  if (!user || !docRef) return;
  setStatus("syncing");
  let snap;
  try { snap = await sdk.getDoc(docRef); } catch (e) { setStatus("error", errText(e)); return; }
  const remote = snap.exists() ? snap.data() : null;
  const localDirty = meta.dirty || (meta.rev === "" && localHasData());
  if (!remote) { await upload(); return; }
  if (remote.rev === meta.rev || (meta.pending && remote.rev === meta.pending)) {
    meta.rev = remote.rev; meta.pending = ""; saveMeta();
    if (meta.dirty) await upload(); else { lastSyncAt = Date.now(); setStatus("ok"); }
    return;
  }
  if (!localDirty) { applyRemote(remote); return; }
  const useCloud = confirm("Bản vẽ trên cloud khác với bản trên máy này.\n\nOK = dùng bản trên CLOUD (ghi đè máy này)\nHủy = giữ bản trên MÁY NÀY (ghi đè cloud)");
  if (useCloud) applyRemote(remote); else await upload();
}

function subscribe() {
  if (unsub) unsub();
  unsub = sdk.onSnapshot(docRef, snap => {
    if (!snap.exists() || snap.metadata.hasPendingWrites) return;
    const d = snap.data();
    if (d.rev === meta.rev || d.rev === meta.pending) return;
    if (meta.dirty || uploadTimer || sigTimer) return;       // đang có thay đổi của máy này chờ đẩy lên
    applyRemote(d);
  }, e => setStatus("error", errText(e)));
}

async function onUser(u) {
  user = u;
  if (!u) {
    if (unsub) { unsub(); unsub = null; } docRef = null;
    setStatus("signedout"); renderModal(); return;
  }
  docRef = sdk.doc(db, "users", u.uid, "data", "chart");
  await reconcile();
  subscribe();
  renderModal();
}

/* ---------- boot ---------- */
async function init() {
  setStatus(configured ? "signedout" : "off");
  if (!localStorage.getItem(DEV_KEY)) { try { localStorage.setItem(DEV_KEY, Math.random().toString(36).slice(2, 10)); } catch {} }
  // wrap persist()/saveAlerts() so every local change is noticed
  for (const name of ["persist", "saveAlerts"]) {
    const f = window[name]; if (typeof f !== "function") continue;
    window[name] = function (...a) { const r = f.apply(this, a); noteLocalChange(); return r; };
  }
  lastSig = buildPayload();
  addEventListener("ns-tabs", () => noteLocalChange());
  setInterval(() => { if (user && docRef && !applying) noteLocalChange(); }, 3000);
  if (!configured) return;
  try {
    const base = "https://www.gstatic.com/firebasejs/" + FB_VER + "/";
    const [A, Au, F] = await Promise.all([import(base + "firebase-app.js"), import(base + "firebase-auth.js"), import(base + "firebase-firestore.js")]);
    sdk = { ...Au, doc: F.doc, getDoc: F.getDoc, setDoc: F.setDoc, onSnapshot: F.onSnapshot };
    const app = A.initializeApp(CFG);
    auth = Au.getAuth(app);
    db = F.initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
    Au.onAuthStateChanged(auth, u => { onUser(u); });
  } catch (e) { setStatus("error", "Không tải được Firebase (mạng bị chặn?)"); }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && user) reconcile(); });
  addEventListener("online", () => { if (user) reconcile(); });
}
init();
})();
