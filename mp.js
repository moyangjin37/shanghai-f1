(() => {
  'use strict';
  const root = document.getElementById('mp-root');
  const circuits = Array.isArray(window.F1_CIRCUITS) ? window.F1_CIRCUITS : [];
  const palette = ['#ff6b00','#38bdf8','#a3e635','#e879f9'];
  // 互联网房间走 MQTT 中继（WebSocket），不需要双方互相打洞；
  // 找不到房主时再回退到旧的 PeerJS P2P 房间（用于兼容旧版本房主）。
  // 所有玩家必须连接同一个中继，避免房主和加入者落在不同节点而互相找不到。
  // 公共节点仅留作本地测试时的备选，不要和 Serverless 同时启用。
  // APK-only relay credentials live in relay-config.js. The public web build
  // ships an empty config so the old MQTT credentials are not published.
  const RELAY_BROKERS = Array.isArray(window.F1_RELAY_BROKERS)
    ? window.F1_RELAY_BROKERS.filter(b => b && b.url)
    : [];
  const RELAY_PREFIX = 'shf1mp/v1/';
  // One tiny retained MQTT record per room. A host is the only writer and
  // refreshes it; players read it once at join and once per reconnect.
  const ROOM_DIRECTORY_PREFIX = 'shf1mp/v2/rooms/';
  const ROOM_DIRECTORY_TTL_MS = 180000;
  const ROOM_DIRECTORY_HEARTBEAT_MS = Math.max(1000, Number(window.F1_ROOM_DIRECTORY_HEARTBEAT_MS) || 45000);
  const ROOM_DIRECTORY_LOOKUP_TIMEOUT_MS = 7000;
  const DEFAULT_ROOM_SERVICE_PORT = 8765;
  const VIRTUAL_RECONNECT_WINDOW_MS = 120000;
  const VIRTUAL_RECONNECT_MAX_DELAY_MS = 8000;
  // 方案 B：Android 房主用腾讯 IM 桥接网页玩家。Android 玩家仍走 EasyTier，
  // 网页玩家只和房主手机单聊，再由房主把消息放进本机 WebSocket 中继。
  const IM_APP_ID_DEFAULT = 1600181249;
  const IM_APP_ID_KEY = 'f1ImAppId';
  const IM_SECRET_KEY = 'f1ImSecret';
  // 网页版地址固定在这里（不提供设置界面）；发布时由构建者填写。
  const IM_WEB_URL_DEFAULT = 'https://moyangjin37.github.io/shanghai-f1/';
  const IM_HOST_SIG_EXPIRE = 86400;
  const IM_GUEST_SIG_EXPIRE = 86400;
  const IM_HEARTBEAT_MS = 2500;
  const IM_GUEST_STALE_MS = 30000;
  const IM_GAME_MIN_INTERVAL_MS = 48;
  const IM_SCRIPTS = {
    sdk: './tencent-im.bundle.js',
    usersig: './f1-usersig.bundle.js'
  };
  const peerOptions = { config: { iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:global.stun.twilio.com:3478' },
    { urls: 'stun:stun.qq.com:3478' }
  ] } };

  let tokenSeq = 0;                 // 每次连接流程的编号；取消/重试后旧回调自动失效
  let room = false, host = false, transport = '', lanMode = '', roomCode = '', brokerLabel = '';
  let peer = null, peers = new Map(), ws = null, frame = null;
  let mqttClient = null, topics = null;
  let players = [], me = null, mode = 'free', laps = 3, trackId = '', seq = 0;
  let booted = false, started = false, initialized = false;
  let heartbeatTimer = null, vlanWatchTimer = null, hostSeenAt = 0, pendingWelcome = null;
  let roomHostIp = '', roomHostPort = 0, roomDirectoryActive = false, roomDirectoryTopic = '';
  let roomDirectoryClient = null, roomDirectoryTimer = null, roomDirectoryPublishing = false;
  let virtualReconnecting = false, virtualReconnectTimer = null, virtualReconnectAttempts = 0, virtualReconnectNotFound = 0, virtualReconnectStartedAt = 0;
  let imState = 'off';              // off | starting | ready | error
  let imStateMessage = '';
  let imChat = null, imAppId = 0, imSecret = '';
  let imUid = '', imHostUid = '';
  let imInvites = [], imInviteSeq = 0;
  let imInvitePending = false;
  let imGuests = new Map();         // host: 网页玩家 IM userID -> { seen }
  let imHostTimer = null;
  let imGameThrottle = new Map();   // host: 发送者 id -> 上次转发 game 的时间
  let imLastGuestGameAt = 0;        // guest: 上次通过 IM 发送 game 的时间
  let imDebugInbound = 0, imDebugOutbound = 0, imDebugLastSend = '';
  let nativeIdleCleanupTimer = null;

  const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const circuitName = id => { const c = circuits.find(x => x.id === id); return c ? (c.nameZh || c.name) : id; };
  function defaultName(){ return '车手' + Math.floor(100 + Math.random()*900); }
  function normalizeLaps(value){ const raw = String(value == null ? '' : value).trim(); if (!raw) return 3; const n = Math.round(Number(raw)); return Number.isFinite(n) ? Math.max(1, Math.min(99, n)) : 3; }
  function randomCode(){ return String(Math.floor(100000 + Math.random()*900000)); }
  function currentTrack(){ return localStorage.getItem('f1TrackId') || circuits[0]?.id || 'cn-2004'; }
  function modal(html){ root.innerHTML = `<div class="mp-layer"><div class="mp-card">${html}</div></div>`; }
  if(root){
    // Keep dismissal delegated on the stable root; connection failures replace their modal often.
    root.addEventListener('click', e => {
      const close = e.target && e.target.closest ? e.target.closest('[data-mp-dismiss]') : null;
      if(close && root.contains(close)){ closeOverlay(); return; }
      const layer = root.querySelector('.mp-layer[data-mp-dismissible="true"]');
      if(layer && e.target === layer) closeOverlay();
    });
    document.addEventListener('keydown', e => {
      if(e.key === 'Escape' && root.querySelector('.mp-layer[data-mp-dismissible="true"]')) closeOverlay();
    });
  }
  function message(text){ const e = document.getElementById('mp-error'); if(e) e.textContent = text; }
  function setWaiting(text){ const p = document.getElementById('mp-wait-text'); if(p) p.textContent = text; }
  function relayTopics(code){ const base = RELAY_PREFIX + code + '/'; return { c2h: base + 'c', h2c: base + 'h' }; }
  function peerErrorText(e){
    switch(e && e.type){
      case 'peer-unavailable': return '找不到房主（房间码可能已失效或房主已离开）';
      case 'unavailable-id': return '房间码冲突';
      case 'network': return '网络不可用或信令连接中断';
      case 'server-error': return '信令服务器返回错误';
      case 'socket-error': return '信令连接失败';
      case 'socket-closed': return '信令连接被关闭';
      case 'browser-incompatible': return '当前浏览器不支持 WebRTC';
      case 'webrtc': return 'WebRTC 连接失败';
      case 'disconnected': return '信令服务器已断开';
      default: return (e && (e.message || e.type)) || '连接失败';
    }
  }
  function loadScript(src, ready){
    return new Promise((resolve, reject) => {
      if(ready()) return resolve();
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => ready() ? resolve() : reject(new Error('联机库未加载：' + src));
      s.onerror = () => { s.remove(); reject(new Error('无法加载联机库：' + src)); };
      document.head.appendChild(s);
    });
  }

  // ---------- 腾讯 IM：Android 房主桥接网页玩家（方案 B） ----------
  function imBuiltinSecret(){
    try { return String(window.__F1_IM_SECRET_BUILTIN || '').trim(); }
    catch(_) { return ''; }
  }
  function imStoredSettings(){
    const builtin = imBuiltinSecret();
    const out = { appId: IM_APP_ID_DEFAULT, secret: builtin };
    if(builtin) return out;
    try {
      const rawApp = localStorage.getItem(IM_APP_ID_KEY);
      if(rawApp && /^\d+$/.test(rawApp)) out.appId = Number(rawApp);
      out.secret = localStorage.getItem(IM_SECRET_KEY) || '';
    } catch(_) {}
    return out;
  }
  function imSaveSettings(appId, secret){
    try {
      localStorage.setItem(IM_APP_ID_KEY, String(appId));
      if(secret) localStorage.setItem(IM_SECRET_KEY, secret);
    } catch(_) {}
  }
  function imInviteBaseUrl(){
    if(/[?&]f1test=1(?:&|$)/.test(location.search) && typeof window.F1_IM_WEB_URL === 'string' && window.F1_IM_WEB_URL){
      return window.F1_IM_WEB_URL;
    }
    return IM_WEB_URL_DEFAULT;
  }
  function imLoadSdk(){
    return loadScript(IM_SCRIPTS.sdk, () => !!(window.TencentCloudChat && window.TencentCloudChat.create));
  }
  function imLoadUserSig(){
    return loadScript(IM_SCRIPTS.usersig, () => !!(window.F1UserSig && window.F1UserSig.generate));
  }
  function imWaitReady(chat, timeoutMs){
    return new Promise((resolve, reject) => {
      const EVENT = window.TencentCloudChat.EVENT;
      let settled = false;
      const timer = setTimeout(() => finish(new Error('腾讯 IM 尚未就绪')), timeoutMs || 15000);
      function onReady(){ finish(null); }
      function finish(err){
        if(settled) return;
        settled = true;
        clearTimeout(timer);
        try { chat.off(EVENT.SDK_READY, onReady); } catch(_) {}
        if(err) reject(err); else resolve();
      }
      try {
        if(chat.isReady && chat.isReady()){ finish(null); return; }
        chat.on(EVENT.SDK_READY, onReady);
        if(chat.isReady && chat.isReady()) finish(null);
      } catch(e) { finish(e); }
    });
  }
  function imHostUidFor(code){ return 'f1host_' + String(code); }
  function imGuestUidFor(n){ return 'f1web_' + roomCode + '_' + n; }
  function b64uEncodeUtf8(str){
    const bytes = new TextEncoder().encode(String(str));
    let bin = '';
    for(const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64uDecodeUtf8(str){
    let s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
    while(s.length % 4) s += '=';
    const bin = atob(s);
    const bytes = new Uint8Array(bin.length);
    for(let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }
  function imIsCustomMessage(msg){
    try {
      return !!msg && msg.type === window.TencentCloudChat.TYPES.MSG_CUSTOM
        && msg.payload && typeof msg.payload.data === 'string';
    } catch(_) { return false; }
  }
  function imIsGameRaw(raw){
    return typeof raw === 'string' && raw.indexOf('"t":"game"') !== -1;
  }
  function imSdkSend(chat, raw, toUid){
    if(!chat || !toUid || !window.TencentCloudChat) return Promise.reject(new Error('腾讯 IM 未登录'));
    imDebugOutbound++;
    try {
      const msg = chat.createCustomMessage({
        to: String(toUid),
        conversationType: window.TencentCloudChat.TYPES.CONV_C2C,
        payload: { data: String(raw) }
      });
      return chat.sendMessage(msg);
    } catch(e) { return Promise.reject(e); }
  }
  function imConnFor(uid){
    return {
      im: true,
      send(obj){
        const raw = typeof obj === 'string' ? obj : JSON.stringify(obj);
        if(imChat) imSdkSend(imChat, raw, uid).catch(() => {});
      }
    };
  }
  function imSendToHost(raw){
    if(!imChat || !imHostUid) return;
    imSdkSend(imChat, raw, imHostUid).then(r => { imDebugLastSend = 'ok code=' + (r && r.code); }, e => { imDebugLastSend = 'err ' + imErrorText(e); });
  }
  function imSendGame(raw){
    const now = Date.now();
    if(now - imLastGuestGameAt < IM_GAME_MIN_INTERVAL_MS) return;
    imLastGuestGameAt = now;
    imSendToHost(raw);
  }
  function imBroadcastToGuests(raw, excludeUid){
    if(!imChat || !imGuests.size) return;
    if(imIsGameRaw(raw)){
      let from = '';
      try { const m = JSON.parse(raw); from = String(m && m.from || ''); } catch(_) {}
      if(!from) return;
      const now = Date.now();
      const last = imGameThrottle.get(from) || 0;
      if(now - last < IM_GAME_MIN_INTERVAL_MS) return;
      imGameThrottle.set(from, now);
    }
    for(const uid of Array.from(imGuests.keys())){
      if(uid === excludeUid) continue;
      imSdkSend(imChat, raw, uid).catch(() => {});
    }
  }
  function imGuestInbound(from, raw){
    if(!from || !roomCode || from.indexOf('f1web_' + roomCode + '_') !== 0) return;
    let m;
    try { m = JSON.parse(raw); } catch(_) { return; }
    if(!m || typeof m.t !== 'string') return;
    let g = imGuests.get(from);
    if(m.t === 'hb'){
      if(g) g.seen = Date.now();
      const hp = players.find(x => x.id === from);
      if(hp) hp.seen = Date.now();
      return;
    }
    if(!g){
      if(m.t !== 'hello') return;
      g = { seen: Date.now() };
      imGuests.set(from, g);
    }
    g.seen = Date.now();
    if(m.id && String(m.id) !== from) return;
    if(!m.id) m.id = from;
    m.conn = imConnFor(from);
    if(m.t === 'game'){
      if(m.from !== from) return;
      applyMessage(m);
      if(ws && ws.readyState === WebSocket.OPEN) try { ws.send(raw); } catch(_) {}
      imBroadcastToGuests(raw, from);
      return;
    }
    hostHandle(m);
    if(m.t === 'hello' && !players.some(p => p.id === from)) imGuests.delete(from);
  }
  function imOnSdkMessages(event){
    const list = event && Array.isArray(event.data) ? event.data
      : (Array.isArray(event) ? event : []);
    for(const msg of list){
      if(!imIsCustomMessage(msg)) continue;
      imDebugInbound++;
      const raw = msg.payload.data;
      const from = String(msg.from || '');
      if(transport === 'im' && !host){
        if(from !== imHostUid) continue;
        hostSeenAt = Date.now();
        applyMessage(raw);
      } else if(transport === 'lan' && host && imState === 'ready'){
        imGuestInbound(from, raw);
      }
    }
  }
  function imOnKickedOut(event){
    const reason = event && event.data && event.data.type ? String(event.data.type) : '';
    if(transport === 'im' && !host){
      exitRoom(false);
      notice('腾讯 IM 登录已失效或账号在其他设备登录，请让房主重新生成邀请链接' + (reason ? '（' + reason + '）' : ''));
      return;
    }
    if(transport === 'lan' && host){
      if(imHostTimer){ clearInterval(imHostTimer); imHostTimer = null; }
      imChat = null;
      const removed = imRemoveAllGuests(false);
      imState = 'error';
      imStateMessage = '腾讯 IM 登录已失效，请重新启用';
      if(removed && room) publish();
      if(room && !started) lobby();
    }
  }
  function imRemoveAllGuests(keepInvites){
    const ids = new Set(imGuests.keys());
    imGuests.clear();
    if(!keepInvites){ imInvites = []; imInviteSeq = 0; }
    if(!ids.size) return false;
    const before = players.length;
    players = players.filter(p => !ids.has(p.id));
    return players.length !== before;
  }
  function pruneImGuests(){
    if(!imGuests.size) return;
    const now = Date.now();
    let removed = false;
    for(const [uid, g] of Array.from(imGuests)){
      if(now - g.seen > IM_GUEST_STALE_MS){ imGuests.delete(uid); removed = true; }
    }
    if(!removed) return;
    const before = players.length;
    players = players.filter(p => !(p.id && String(p.id).indexOf('f1web_' + roomCode + '_') === 0) || imGuests.has(p.id));
    if(players.length !== before) publish();
  }
  function startImHostTimer(){
    if(imHostTimer){ clearInterval(imHostTimer); imHostTimer = null; }
    imHostTimer = setInterval(() => {
      if(imState !== 'ready' || !host) return;
      if(me) publishRaw(JSON.stringify({ t:'hb', id: me.id }));
      pruneImGuests();
    }, IM_HEARTBEAT_MS);
  }
  function imErrorText(e){
    if(!e) return '登录失败';
    if(e.errorMessage) return String(e.errorMessage);
    if(e.message) return String(e.message);
    if(e.msg) return String(e.msg);
    if(e.code) return '错误码 ' + e.code;
    return '登录失败';
  }
  async function startImHost(){
    if(!host || transport !== 'lan' || lanMode !== 'virtual' || !room) return;
    if(imState === 'ready' || imState === 'starting') return;
    const settings = imStoredSettings();
    if(!settings.secret){
      imState = 'error'; imStateMessage = '未保存 SecretKey，请先点“设置并启用”';
      if(room && !started) lobby();
      return;
    }
    const token = tokenSeq;
    imState = 'starting'; imStateMessage = '';
    imAppId = settings.appId; imSecret = settings.secret;
    imUid = imHostUidFor(roomCode); imHostUid = imUid;
    imGuests.clear(); imGameThrottle.clear();
    if(room && !started) lobby();
    let chat = null;
    try {
      await imLoadSdk();
      await imLoadUserSig();
      if(token !== tokenSeq || !host || transport !== 'lan' || !room) return;
      const userSig = window.F1UserSig.generate(imAppId, imSecret, imUid, IM_HOST_SIG_EXPIRE);
      chat = window.TencentCloudChat.create({ SDKAppID: imAppId });
      await chat.login({ userID: imUid, userSig });
      await imWaitReady(chat);
      if(token !== tokenSeq || !host || transport !== 'lan' || !room){
        try { chat.logout(); } catch(_) {}
        return;
      }
      imChat = chat;
      chat.on(window.TencentCloudChat.EVENT.MESSAGE_RECEIVED, imOnSdkMessages);
      chat.on(window.TencentCloudChat.EVENT.KICKED_OUT, imOnKickedOut);
      imState = 'ready';
      imStateMessage = '';
      startImHostTimer();
      if(room && !started) lobby();
    } catch(e) {
      if(token !== tokenSeq) return;
      if(chat){
        try { chat.off(window.TencentCloudChat.EVENT.MESSAGE_RECEIVED, imOnSdkMessages); } catch(_) {}
        try { chat.off(window.TencentCloudChat.EVENT.KICKED_OUT, imOnKickedOut); } catch(_) {}
        try { chat.logout(); } catch(_) {}
      }
      imState = 'error';
      imStateMessage = imErrorText(e);
      if(room && !started) lobby();
    }
  }
  function imStopHost(){
    if(host && transport === 'lan' && imChat && imGuests.size){
      const closed = JSON.stringify({ t:'closed', id: me ? me.id : '' });
      for(const uid of Array.from(imGuests.keys())){
        try { imSdkSend(imChat, closed, uid).catch(() => {}); } catch(_) {}
      }
    }
    const chat = imChat;
    imChat = null;
    if(imHostTimer){ clearInterval(imHostTimer); imHostTimer = null; }
    imState = 'off'; imStateMessage = '';
    imRemoveAllGuests(false);
    imGameThrottle.clear();
    if(chat){
      try { chat.off(window.TencentCloudChat.EVENT.MESSAGE_RECEIVED, imOnSdkMessages); } catch(_) {}
      try { chat.off(window.TencentCloudChat.EVENT.KICKED_OUT, imOnKickedOut); } catch(_) {}
      setTimeout(() => { try { chat.logout(); } catch(_) {} }, 700);
    }
    if(room){
      publish();
      if(!started) lobby();
    }
  }
  function imOpenSettings(){
    const s = imStoredSettings();
    modal(`<h2>iPhone 网页玩家设置</h2>`
      + `<p class="mp-note">腾讯 IM 信息只保存在这台安卓手机上，不写入网页。SecretKey 用于在手机上生成短期签名；网页版地址已经固定在版本里，不需要填写。</p>`
      + `<div class="mp-row"><span class="mp-label">SDKAppID</span><input id="im-appid" inputmode="numeric" autocomplete="off" value="${esc(s.appId)}"></div>`
      + `<div class="mp-row"><span class="mp-label">SecretKey</span><input id="im-secret" type="password" autocomplete="off" placeholder="${s.secret ? '已保存，留空不修改' : '粘贴 SecretKey'}"></div>`
      + `<div class="mp-error" id="mp-error"></div>`
      + `<div class="mp-row"><button class="mp-btn primary" id="im-setup-save" type="button">保存并启用</button><button class="mp-btn" id="im-setup-cancel" type="button">取消</button></div>`);
    const cancel = document.getElementById('im-setup-cancel');
    if(cancel) cancel.onclick = () => { if(room && !started) lobby(); };
    const save = document.getElementById('im-setup-save');
    if(save) save.onclick = () => {
      const appEl = document.getElementById('im-appid');
      const secEl = document.getElementById('im-secret');
      const appId = Number(appEl ? appEl.value.trim() : '');
      const secret = (secEl ? secEl.value.trim() : '') || s.secret;
      if(!Number.isFinite(appId) || appId <= 0){ message('SDKAppID 不正确'); return; }
      if(!secret){ message('请填写 SecretKey'); return; }
      imSaveSettings(appId, secret);
      if(room && !started) lobby();
      startImHost();
    };
  }
  async function imCopyText(text){
    if(window.DshClipboard && typeof window.DshClipboard.copy === 'function'){
      try { if(window.DshClipboard.copy(String(text))) return true; } catch(_) {}
    }
    if(navigator.clipboard && navigator.clipboard.writeText){
      try { await navigator.clipboard.writeText(text); return true; } catch(_) {}
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch(_) { return false; }
  }
  function imShowInvite(idx){
    const inv = imInvites[idx];
    if(!inv) return;
    modal(`<h2>邀请 ${esc(inv.label)}</h2>`
      + `<p class="mp-note">用 iPhone 的 Safari 打开下面的链接。链接里包含该玩家的短期登录签名，只发给要邀请的人。</p>`
      + `<textarea id="im-link" readonly rows="6" class="mp-link">${esc(inv.url)}</textarea>`
      + `<div class="mp-row"><button class="mp-btn primary" id="im-link-copy" type="button">复制链接</button><button class="mp-btn" id="im-link-back" type="button">返回大厅</button></div>`
      + `<div class="mp-error" id="mp-error"></div>`);
    const ta = document.getElementById('im-link');
    if(ta){ ta.focus(); ta.select(); }
    const copy = document.getElementById('im-link-copy');
    if(copy) copy.onclick = async () => { if(await imCopyText(inv.url)) message('邀请链接已复制'); else message('复制失败，请长按输入框全选复制'); };
    const back = document.getElementById('im-link-back');
    if(back) back.onclick = () => { if(room && !started) lobby(); };
  }
  async function imCopyInvite(idx){
    const inv = imInvites[idx];
    if(!inv) return;
    const ok = await imCopyText(inv.url);
    message(ok ? '邀请链接已复制，发给 iPhone 用 Safari 打开' : '复制失败，请点“查看”后手动复制');
    if(!ok) imShowInvite(idx);
  }
  function imCreateInvite(){
    if(imState !== 'ready' || !window.F1UserSig){ message('请先启用 iPhone 网页玩家'); return; }
    const baseUrl = imInviteBaseUrl();
    if(!baseUrl){ message('此版本未配置网页版地址，无法生成邀请'); return; }
    if(players.length >= 4){ message('房间已满（最多 4 人）'); return; }
    const n = ++imInviteSeq;
    const uid = imGuestUidFor(n);
    const sig = window.F1UserSig.generate(imAppId, imSecret, uid, IM_GUEST_SIG_EXPIRE);
    const payload = b64uEncodeUtf8(JSON.stringify({
      v: 1, app: imAppId, room: roomCode, host: imUid, uid, sig, name: '网页玩家' + n
    }));
    const url = baseUrl + (baseUrl.indexOf('?') >= 0 ? '&' : '?') + 'im=' + payload;
    imInvites.push({ uid, label: '网页玩家 ' + n, url });
    if(imInvites.length > 6) imInvites.shift();
    lobby();
    imCopyInvite(imInvites.length - 1);
  }
  async function imInviteNow(){
    if(!host || !room){ message('请先创建房间'); return; }
    if(imState === 'ready'){ imCreateInvite(); return; }
    if(imInvitePending) return;
    imInvitePending = true;
    try {
      if(imState !== 'starting') startImHost();
      const deadline = Date.now() + 25000;
      while(Date.now() < deadline){
        if(!host || !room) return;
        if(imState === 'ready'){ imCreateInvite(); return; }
        if(imState === 'error'){
          message('生成失败：' + (imStateMessage || '腾讯 IM 登录失败'));
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 120));
      }
      message(imState === 'ready' ? '' : '腾讯 IM 登录还没完成，请稍后再点一次');
    } finally {
      imInvitePending = false;
    }
  }
  function imLobbySection(){
    const ready = imState === 'ready';
    const builtin = !!imBuiltinSecret();
    let line = builtin ? '点击下方按钮，自动生成并复制邀请链接。' : '未启用';
    if(imState === 'starting') line = '正在登录腾讯 IM，登录后会自动生成并复制链接…';
    else if(imState === 'error') line = imStateMessage || '启用失败';
    else if(ready) line = '已启用；Android 玩家走 EasyTier，iPhone 走本机 IM 桥接。';
    let controls = '';
    if(ready){
      controls = `<div class="mp-row"><button class="mp-btn primary" id="mp-im-invite" type="button" ${players.length >= 4 ? 'disabled' : ''}>生成并复制邀请链接</button><button class="mp-btn" id="mp-im-stop" type="button">关闭网页玩家</button></div>`;
    } else if(imState !== 'starting' && builtin){
      controls = `<div class="mp-row"><button class="mp-btn primary" id="mp-im-invite" type="button" ${players.length >= 4 ? 'disabled' : ''}>${imState === 'error' ? '重试并生成链接' : '生成并复制邀请链接'}</button></div>`;
    } else if(imState !== 'starting'){
      controls = `<div class="mp-row"><button class="mp-btn" id="mp-im-setup" type="button">${imState === 'error' ? '重新设置' : '设置并启用'}</button></div>`;
    }
    const list = ready && imInvites.length
      ? `<div class="mp-invites">${imInvites.map((inv, i) => `<div class="mp-invite"><span>${esc(inv.label)}</span><button class="mp-btn" type="button" data-im-copy="${i}">复制链接</button><button class="mp-btn" type="button" data-im-view="${i}">查看</button></div>`).join('')}</div>`
      : '';
    const webNote = ready && !imInviteBaseUrl()
      ? '<p class="mp-note">此版本未配置网页版地址，暂时无法生成邀请。</p>'
      : '';
    const secretNote = builtin
      ? 'SecretKey 已内置在本机安装包，无需填写；邀请链接里是短期签名，不是 SecretKey。'
      : 'SecretKey 只保存在本机。';
    return `<hr><div class="mp-im-box"><p class="mp-note"><b>iPhone 网页玩家（腾讯 IM）</b>：${esc(line)}</p>${controls}${webNote}${list}<p class="mp-note">网页地址已固定在版本内不可修改；${secretNote}</p></div>`;
  }
  function wireImLobby(){
    const setup = document.getElementById('mp-im-setup');
    if(setup) setup.onclick = imOpenSettings;
    const invite = document.getElementById('mp-im-invite');
    if(invite) invite.onclick = imInviteNow;
    const stop = document.getElementById('mp-im-stop');
    if(stop) stop.onclick = imStopHost;
    root.querySelectorAll('[data-im-copy]').forEach(b => {
      b.onclick = () => imCopyInvite(Number(b.dataset.imCopy));
    });
    root.querySelectorAll('[data-im-view]').forEach(b => {
      b.onclick = () => imShowInvite(Number(b.dataset.imView));
    });
  }
  function imInviteFromLocation(){
    try {
      const params = new URLSearchParams(location.search);
      const raw = params.get('im');
      if(!raw) return null;
      const inv = JSON.parse(b64uDecodeUtf8(raw));
      if(!inv || inv.v !== 1) return null;
      if(!/^\d{6}$/.test(String(inv.room || ''))) return null;
      if(!inv.app || !inv.host || !inv.uid || !inv.sig) return null;
      return inv;
    } catch(_) { return null; }
  }
  function joinImInvite(inv){
    const token = ++tokenSeq;
    const appId = Number(inv.app);
    if(!inv || !Number.isFinite(appId) || appId <= 0){
      failCard('无法加入网页房间', '邀请链接无效');
      return;
    }
    cleanup();
    transport = 'im'; host = false; lanMode = ''; roomCode = String(inv.room);
    imAppId = appId; imUid = String(inv.uid); imHostUid = String(inv.host);
    imInviteSeq = 0; imInvites = [];
    mode = 'free'; laps = 3; trackId = '';
    me = assignPlayer(inv.name || defaultName(), false);
    me.id = imUid;
    waitingCard('正在加入网页房间…', '正在登录腾讯 IM…');
    imState = 'starting';
    imLoadSdk().then(() => {
      if(token !== tokenSeq) return;
      const chat = window.TencentCloudChat.create({ SDKAppID: appId });
      return chat.login({ userID: imUid, userSig: String(inv.sig) }).then(() => imWaitReady(chat)).then(() => {
        if(token !== tokenSeq){
          try { chat.logout(); } catch(_) {}
          return;
        }
        imChat = chat;
        chat.on(window.TencentCloudChat.EVENT.MESSAGE_RECEIVED, imOnSdkMessages);
        chat.on(window.TencentCloudChat.EVENT.KICKED_OUT, imOnKickedOut);
        setWaiting('等待房主响应…');
        return waitForReply(() => imSendToHost(JSON.stringify({ t:'hello', id: me.id, name: me.name })), 8000)
          .then(result => {
            if(token !== tokenSeq) return;
            if(result.ok) return;
            throw new Error(result.reason || '房主没有响应');
          });
      });
    }).then(() => {
      if(token !== tokenSeq) return;
      // 房主会在 welcome 后立刻发送 state；由 applyMessage 打开游戏与大厅。
    }).catch(e => {
      if(token !== tokenSeq) return;
      cleanup();
      failCard('无法加入网页房间', imErrorText(e) || '腾讯 IM 登录失败', [
        { label:'重试', run:() => joinImInvite(inv) }
      ]);
    });
  }

  // ---------- 等待/失败弹窗：任何等待中的窗口都能取消，失败后都能关闭 ----------
  function waitingCard(title, text){
    modal(`<h2>${esc(title)}</h2><p id="mp-wait-text">${esc(text)}</p><div class="mp-error" id="mp-error"></div><div class="mp-row"><button class="mp-btn" id="mp-cancel-wait" type="button">取消</button></div>`);
    const b = document.getElementById('mp-cancel-wait');
    if(b) b.onclick = backToMpMenu;
    const layer = root.querySelector('.mp-layer');
    if(layer) layer.addEventListener('click', e => { if(e.target === layer) backToMpMenu(); });
  }
  function failCard(title, text, actions){
    const acts = (actions || []).map((a, i) => `<button class="mp-btn${i === 0 ? ' primary' : ''}" data-mp-act="${i}" type="button">${esc(a.label)}</button>`).join('');
    modal(`<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="mp-row">${acts}<button class="mp-btn" id="mp-fail-close" data-mp-dismiss type="button">关闭</button></div>`);
    const layer = root.querySelector('.mp-layer');
    if(layer) layer.dataset.mpDismissible = 'true';
    root.querySelectorAll('[data-mp-act]').forEach(b => {
      b.onclick = () => { const a = (actions || [])[Number(b.dataset.mpAct)]; if(a && a.run) a.run(); };
    });
  }
  function closeOverlay(){
    tokenSeq++;
    try { cleanup(); } finally { root.replaceChildren(); }
  }
  function backToMpMenu(){ tokenSeq++; cleanup(); menu(); }

  // ---------- 连接清理 ----------
  function endMqttClient(c){
    if(!c) return;
    try { c.removeAllListeners(); c.end(true); } catch(_) {}
  }
  function cleanup(){
    const wasLanHost = host && transport === 'lan';
    const wasVirtualLan = transport === 'lan' && lanMode === 'virtual';
    if(heartbeatTimer){ clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if(vlanWatchTimer){ clearInterval(vlanWatchTimer); vlanWatchTimer = null; }
    if(roomDirectoryTimer){ clearInterval(roomDirectoryTimer); roomDirectoryTimer = null; }
    if(virtualReconnectTimer){ clearTimeout(virtualReconnectTimer); virtualReconnectTimer = null; }
    if(imHostTimer){ clearInterval(imHostTimer); imHostTimer = null; }
    imGameThrottle.clear();
    const imChatRef = imChat;
    const wasImHost = host && transport === 'lan';
    const imGuestIds = Array.from(imGuests.keys());
    imChat = null;
    if(imChatRef){
      try {
        if(window.TencentCloudChat){
          imChatRef.off(window.TencentCloudChat.EVENT.MESSAGE_RECEIVED, imOnSdkMessages);
          imChatRef.off(window.TencentCloudChat.EVENT.KICKED_OUT, imOnKickedOut);
        }
      } catch(_) {}
      if(wasImHost && imGuestIds.length){
        const closed = JSON.stringify({ t:'closed', id: me ? me.id : '' });
        for(const uid of imGuestIds){
          try { imSdkSend(imChatRef, closed, uid).catch(() => {}); } catch(_) {}
        }
      }
      setTimeout(() => { try { imChatRef.logout(); } catch(_) {} }, 900);
    }
    imState = 'off'; imStateMessage = '';
    imUid = ''; imHostUid = '';
    imGuests.clear(); imInvites = []; imInviteSeq = 0; imLastGuestGameAt = 0;
    virtualReconnecting = false; virtualReconnectAttempts = 0; virtualReconnectNotFound = 0; virtualReconnectStartedAt = 0;
    roomDirectoryPublishing = false;
    const directoryClient = roomDirectoryClient;
    const directoryTopic = roomDirectoryTopic;
    roomDirectoryClient = null; roomDirectoryTopic = '';
    if(directoryClient){
      if(host && roomDirectoryActive && directoryTopic) clearRoomDirectory(directoryClient, directoryTopic);
      else endMqttClient(directoryClient);
    }
    if(mqttClient){ const c = mqttClient; mqttClient = null; endMqttClient(c); }
    if(peer){ const p = peer; peer = null; try { p.removeAllListeners(); p.destroy(); } catch(_) {} }
    if(ws){ const w = ws; ws = null; try { w.onclose = null; w.onmessage = null; w.onerror = null; w.onopen = null; w.close(); } catch(_) {} }
    if(wasLanHost && window.DshLan){ try { DshLan.stopHost(); } catch(_) {} }
    if(wasVirtualLan && window.DshLan && DshLan.stopVirtualLan){ try { DshLan.stopVirtualLan(); } catch(_) {} }
    if(frame){ try { frame.contentWindow.postMessage({source:'f1mp',type:'dispose'}, location.origin); } catch(_) {} frame.remove(); frame = null; }
    if(pendingWelcome){ const p = pendingWelcome; pendingWelcome = null; clearTimeout(p.timer); p.resolve({ok:false, reason:'已取消'}); }
    peers.clear(); players = []; me = null; room = false; host = false; transport = ''; lanMode = ''; roomCode = '';
    brokerLabel = ''; topics = null; booted = false; started = false; initialized = false;
    roomHostIp = ''; roomHostPort = 0; roomDirectoryActive = false;
    hostSeenAt = 0;
  }
  function closeRelayWithNotice(){
    const c = mqttClient;
    if(!c || !topics) return;
    mqttClient = null;
    if(heartbeatTimer){ clearInterval(heartbeatTimer); heartbeatTimer = null; }
    const payload = JSON.stringify({ t:'closed', id: me && me.id || '' });
    const topic = host ? topics.h2c : topics.c2h;
    let done = false;
    const finish = () => { if(done) return; done = true; endMqttClient(c); };
    try { c.publish(topic, payload, { qos:1 }, finish); } catch(_) { finish(); }
    setTimeout(finish, 1200);
  }
  function notifyRoomClosed(){
    const msg = JSON.stringify({ t:'closed', id: me && me.id || '' });
    if(transport === 'relay') closeRelayWithNotice();
    else if(transport === 'p2p'){
      if(host){ for(const c of peers.values()) if(c.open) try { c.send(msg); } catch(_) {} }
      else { const c = peers.get('host'); if(c && c.open) try { c.send(msg); } catch(_) {} }
    }
    else if(transport === 'lan' && ws && ws.readyState === 1) try { ws.send(msg); } catch(_) {}
    else if(transport === 'im') imSendToHost(msg);
  }
  function exitRoom(notify){
    if(notify && room) notifyRoomClosed();
    cleanup();
    root.replaceChildren();
  }
  function notice(text){
    modal(`<h2>提示</h2><p>${esc(text)}</p><div class="mp-row"><button class="mp-btn primary" id="mp-notice-ok" type="button">返回菜单</button></div>`);
    const b = document.getElementById('mp-notice-ok');
    if(b) b.onclick = closeOverlay;
  }

  // ---------- 房间消息 ----------
  function playerRows(){
    return players.map(p => `<div class="mp-player"><span><b style="color:${p.color}">●</b> ${esc(p.name)}${p.isHost ? ' · 房主' : ''}${p.id === me.id ? ' · 你' : ''}</span><span>${p.ready ? '已准备' : (p.boot ? '游戏已加载' : '加载中…')}</span></div>`).join('');
  }
  function lobby(){
    if(!room || started) return;
    const draftEl = document.getElementById('mp-name-edit');
    const draft = draftEl ? draftEl.value : null;
    const virtualLan = transport === 'lan' && lanMode === 'virtual';
    const addr = transport === 'lan'
      ? (virtualLan ? `房间码：<b>${esc(roomCode)}</b>` : `局域网地址：<b>${esc(roomCode)}</b>`)
      : `房间码：<b>${esc(roomCode)}</b>`;
    const channel = transport === 'relay'
      ? `中继 · ${brokerLabel || '在线中继'}`
      : (transport === 'p2p' ? 'P2P 直连'
        : (transport === 'im' ? '腾讯 IM · 经房主手机'
          : (virtualLan ? (roomDirectoryActive ? '内置虚拟局域网 · 房间目录' : '内置虚拟局域网') : '局域网直连')));
    const ready = players.find(p => p.id === me.id)?.ready;
    const allSet = !!players.length && players.every(p => p.ready && p.boot);
    const imSection = (host && transport === 'lan' && lanMode === 'virtual') ? imLobbySection() : '';
    const hostStart = host
      ? `<div class="mp-start-row"><span class="mp-start-hint" aria-live="polite">${allSet ? '全员已准备，可以开始比赛。' : (ready ? '等待全员准备…' : '请先点“准备”，再开始比赛。')}</span><button class="mp-btn start" id="mp-start" type="button" ${allSet ? '' : 'disabled'}>开始游戏</button></div>`
      : `<p class="mp-wait-host" aria-live="polite">${allSet ? '全员已准备，等待房主开始比赛…' : '等待全员准备…'}</p>`;
    modal(`<h2>联机大厅</h2><p>${addr}　·　${esc(circuitName(trackId))}　·　${mode === 'laps' ? laps + ' 圈比赛' : '自由同跑'}</p><p class="mp-note">通道：${esc(channel)}</p><div id="mp-player-list">${playerRows()}</div><p class="mp-note" id="mp-progress">${booted ? '游戏已加载，可以准备。' : '游戏加载中…'}</p>${hostStart}<div class="mp-row"><span class="mp-label">昵称</span><input id="mp-name-edit" maxlength="12" placeholder="输入你的昵称（最多 12 字）" value="${esc(me.name)}"><button class="mp-btn" id="mp-rename">保存昵称</button></div><div class="mp-row"><button class="mp-btn primary" id="mp-ready" ${booted ? '' : 'disabled'}>${ready ? '取消准备' : '准备'}</button><button class="mp-btn" id="mp-leave">退出房间</button></div>${imSection}<div class="mp-error" id="mp-error"></div>`);
    if(draft !== null){ const d = document.getElementById('mp-name-edit'); if(d) d.value = draft; }
    const rename = () => {
      const el = document.getElementById('mp-name-edit');
      const v = el ? el.value.trim().slice(0, 12) : '';
      if(!v){ message('昵称不能为空'); return; }
      if(v === me.name) return;
      me.name = v; localStorage.setItem('f1MpName', v);
      if(host){ const p = players.find(x => x.id === me.id); if(p) p.name = v; publish(); }
      else send({ t:'rename', name:v });
      lobby();
    };
    document.getElementById('mp-rename').onclick = rename;
    const ni = document.getElementById('mp-name-edit');
    if(ni) ni.addEventListener('keydown', e => { if(e.key === 'Enter'){ e.preventDefault(); rename(); } });
    document.getElementById('mp-ready').onclick = () => {
      me.ready = !ready;
      if(host) publish(); else send({ t:'ready', ready: me.ready });
      lobby();
    };
    document.getElementById('mp-leave').onclick = () => exitRoom(true);
    const startBtn = document.getElementById('mp-start');
    if(startBtn) startBtn.onclick = startRace;
    wireImLobby();
  }
  function menu(){
    const lanAvailable = !!window.DshLan;
    const vlanAvailable = !!(window.DshLan && window.DshLan.virtualLanState && window.DshLan.startVirtualLanAt);
    const relayAvailable = RELAY_BROKERS.length > 0;
    const intro = vlanAvailable
      ? '安卓内置联机：房主定时上传房间号和房主虚拟 IP；玩家只在加入和断线重连时查询一次房间目录，不持续轮询。游戏数据经 EasyTier 传输，不经过房间目录。不用注册，也不用逐台授权。'
      : (lanAvailable
        ? '选择互联网房间或同一 Wi-Fi 局域网。'
        : (relayAvailable ? '选择互联网房间；局域网房间仅 Android 客户端支持。' : '网页玩家请让安卓房主生成邀请链接，再用 Safari 打开。'));
    const vlanSection = vlanAvailable
      ? `<div class="mp-row"><button class="mp-btn primary" id="mp-vlan-create" type="button">创建房间</button><input id="mp-vlan-code" inputmode="numeric" maxlength="6" placeholder="6 位房间码"><button class="mp-btn" id="mp-vlan-join" type="button">加入房间</button></div><p class="mp-note">房间目录只保存房间号、房主虚拟 IP 和房间服务端口；房主每 45 秒更新一次。连接断开后会自动重新查询目录并重连。双方都要用 3.5.2+ 安卓版；首次会弹出一次系统“允许 VPN”。房主还可在大厅里用腾讯 IM 邀请 iPhone 网页玩家（网页版需 HTTPS）。</p>`
      : '';
    const internetSection = vlanAvailable
      ? ''
      : (relayAvailable
        ? `<div class="mp-row"><button class="mp-btn primary" id="mp-create" type="button">创建互联网房间</button><input id="mp-code" inputmode="numeric" maxlength="6" placeholder="6 位房间码"><button class="mp-btn" id="mp-join" type="button">加入</button></div><p class="mp-note">互联网房间经中继服务器转发，不用同一 Wi-Fi，也不依赖打洞；双方请使用最新版本。加入时如果找不到中继房主，会自动尝试旧版 P2P 房间。iPhone 网页玩家请让安卓房主生成邀请链接，再用 Safari 打开。</p>`
        : '<p class="mp-note">这个网页版不带旧的互联网中继账号。要加入房间，请打开安卓房主生成的邀请链接。</p>');
    const lanSection = lanAvailable
      ? `<hr><p class="mp-note">同一 Wi-Fi（没有外网时也可用）</p><div class="mp-row"><button class="mp-btn primary" id="mp-lan-host" type="button">创建局域网主机</button><button class="mp-btn" id="mp-discover" type="button">搜索局域网</button></div><div class="mp-row"><input id="mp-address" placeholder="主机 IP:端口，例如 192.168.1.8:8765"><button class="mp-btn" id="mp-lan-join" type="button">手动加入</button></div><div class="mp-note" id="mp-found"></div>`
      : '';
    modal(`<h2>联机对战</h2><p>最多 4 人。${intro}</p><div class="mp-row"><span class="mp-label">昵称</span><input id="mp-name" maxlength="12" placeholder="输入你的昵称（最多 12 字）" value="${esc(localStorage.getItem('f1MpName') || defaultName())}"></div><div class="mp-row"><span class="mp-label">模式</span><select id="mp-mode"><option value="free">自由同跑 · 实时名次</option><option value="laps">正式比赛 · 自定义圈数</option></select><span class="mp-mode-laps" id="mp-laps-wrap"><span class="mp-label">圈数</span><input id="mp-laps" type="number" min="1" max="99" step="1" inputmode="numeric" value="3" aria-label="正式比赛圈数" title="1–99 圈"></span></div>${vlanSection}${internetSection}${lanSection}<div class="mp-error" id="mp-error"></div><div class="mp-row"><button class="mp-btn" id="mp-cancel" type="button">返回菜单</button></div>`);
    const name = () => { const n = document.getElementById('mp-name').value.trim().slice(0, 12) || defaultName(); localStorage.setItem('f1MpName', n); return n; };
    const modeEl = document.getElementById('mp-mode');
    const lapsEl = document.getElementById('mp-laps');
    const lapsWrap = document.getElementById('mp-laps-wrap');
    const syncLaps = () => { const on = modeEl.value === 'laps'; lapsWrap.classList.toggle('show', on); lapsEl.disabled = !on; };
    modeEl.addEventListener('change', syncLaps); syncLaps();
    const readLaps = () => { const n = normalizeLaps(lapsEl.value); lapsEl.value = String(n); return n; };
    document.getElementById('mp-cancel').onclick = () => { tokenSeq++; cleanup(); root.replaceChildren(); };
    const createBtn = document.getElementById('mp-create');
    if(createBtn) createBtn.onclick = () => createInternet(name(), modeEl.value, readLaps());
    const joinBtn = document.getElementById('mp-join');
    if(joinBtn) joinBtn.onclick = () => joinInternet(name(), document.getElementById('mp-code').value.trim());
    const vlanCreate = document.getElementById('mp-vlan-create');
    if(vlanCreate) vlanCreate.onclick = () => createVirtualHost(name(), modeEl.value, readLaps());
    const vlanJoin = document.getElementById('mp-vlan-join');
    if(vlanJoin) vlanJoin.onclick = () => joinVirtualRoom(name(), document.getElementById('mp-vlan-code').value.trim());
    const lanHost = document.getElementById('mp-lan-host');
    if(lanHost) lanHost.onclick = () => createLan(name(), modeEl.value, readLaps());
    const lanJoin = document.getElementById('mp-lan-join');
    if(lanJoin) lanJoin.onclick = () => joinLan(name(), document.getElementById('mp-address').value.trim());
    const discoverBtn = document.getElementById('mp-discover');
    if(discoverBtn) discoverBtn.onclick = discover;
  }

  function publishRaw(raw){
    if(transport === 'relay'){
      if(mqttClient && mqttClient.connected) try { mqttClient.publish(host ? topics.h2c : topics.c2h, raw, { qos:0 }); } catch(_) {}
    } else if(transport === 'p2p'){
      if(host){ for(const c of peers.values()) if(c.open) try { c.send(raw); } catch(_) {} }
      else { const c = peers.get('host'); if(c && c.open) try { c.send(raw); } catch(_) {} }
    } else if(transport === 'lan'){
      if(ws && ws.readyState === WebSocket.OPEN) try { ws.send(raw); } catch(_) {}
      if(host && imState === 'ready') imBroadcastToGuests(raw);
    } else if(transport === 'im'){
      if(imIsGameRaw(raw)) imSendGame(raw); else imSendToHost(raw);
    }
  }
  function send(obj){
    if(me && !obj.id) obj.id = me.id;
    publishRaw(JSON.stringify(obj));
  }
  function sendTo(c, m){ if(c && c.send) try { c.send(JSON.stringify(m)); } catch(_) {} }
  function assignPlayer(name, isHost){ return { id:'p' + Math.random().toString(36).slice(2, 10), name: String(name || '').slice(0, 12) || '车手', slot:0, isHost, ready:false, boot:false, color:palette[0] }; }
  function freeSlot(){ for(let i = 0; i < 4; i++) if(!players.some(p => p.slot === i)) return i; return -1; }
  function publish(){
    if(!host) return;
    players.forEach(p => { p.color = palette[p.slot] || palette[0]; });
    const statePlayers = players.map(p => ({ id:p.id, name:p.name, slot:p.slot, isHost:!!p.isHost, ready:!!p.ready, boot:!!p.boot, color:p.color }));
    publishRaw(JSON.stringify({ t:'state', id: me.id, players: statePlayers, mode, laps, trackId, roomCode, started }));
    refreshFrame();
    if(room && !started) lobby();
  }
  function refreshFrame(){ if(frame && frame.contentWindow && me) frame.contentWindow.postMessage({source:'f1mp',type:'roster',players}, location.origin); }
  function openFrame(){
    if(frame) return;
    frame = document.createElement('iframe');
    frame.className = 'mp-game';
    frame.allow = 'autoplay';
    frame.src = './game.html?track=' + encodeURIComponent(trackId) + '&mp=1';
    document.body.appendChild(frame);
    frame.addEventListener('load', () => { initialized = false; });
  }
  window.addEventListener('message', ev => {
    if(!frame || ev.source !== frame.contentWindow || ev.origin !== location.origin) return;
    const m = ev.data; if(!m || m.source !== 'f1game') return;
    if(m.type === 'bootProgress'){
      const e = document.getElementById('mp-progress');
      if(e) e.textContent = `游戏加载 ${Math.max(0, Math.min(100, Number(m.pct) || 0))}% ${m.label || ''}`;
    } else if(m.type === 'bootReady'){
      booted = true;
      if(!initialized){ toGame(initMessage()); initialized = true; }
      const p = players.find(x => x.id === me.id); if(p) p.boot = true;
      if(host) publish(); else send({ t:'boot' });
      lobby();
    } else if(m.type === 'bootError'){
      message(m.message || '游戏加载失败');
    } else if(m.type === 'game'){
      send({ t:'game', from: me.id, data: m.data });
    } else if(m.type === 'exit'){
      exitRoom(true);
    } else if(m.type === 'returnToLobby'){
      if(host) returnToLobby();
      else if(room) send({ t:'returnToLobby' });
    }
  });
  function toGame(msg){ if(!frame || !frame.contentWindow) return; frame.contentWindow.postMessage(msg, location.origin); }
  function initMessage(){ return { source:'f1mp', type:'init', playerId:me.id, slot:me.slot, name:me.name, isHost:me.isHost, mode, laps, trackId, players, localNet:transport === 'lan' }; }

  function settleWelcome(result){
    const e = pendingWelcome;
    if(!e) return;
    pendingWelcome = null;
    clearTimeout(e.timer);
    e.resolve(result);
  }
  function waitForReply(sendFn, timeoutMs){
    return new Promise(resolve => {
      const entry = { resolve, timer: 0 };
      entry.timer = setTimeout(() => {
        if(pendingWelcome === entry) pendingWelcome = null;
        resolve({ ok:false, reason:'等待房主响应超时' });
      }, timeoutMs);
      pendingWelcome = entry;
      try {
        sendFn();
      } catch(e) {
        clearTimeout(entry.timer);
        if(pendingWelcome === entry) pendingWelcome = null;
        resolve({ ok:false, reason: e.message || '发送加入请求失败' });
      }
    });
  }
  function waitForWelcome(client, t, meObj, timeoutMs){
    return waitForReply(() => client.publish(t.c2h, JSON.stringify({ t:'hello', id: meObj.id, name: meObj.name }), { qos:0 }), timeoutMs);
  }
  function applyMessage(raw){
    let m; try { m = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch(_) { return; }
    if(!m || typeof m.t !== 'string') return;
    if(m.t === 'state' && !host){
      players = Array.isArray(m.players) ? m.players : [];
      mode = m.mode === 'laps' ? 'laps' : 'free';
      laps = normalizeLaps(m.laps);
      trackId = m.trackId || trackId;
      roomCode = m.roomCode || roomCode;
      me = players.find(p => p.id === me?.id) || me;
      if(typeof m.started === 'boolean') started = m.started;
      openFrame();
      if(room){
        if(started) root.replaceChildren();
        else lobby();
      }
      toGame({ source:'f1mp', type:'roster', players });
      if(booted && !initialized){ toGame(initMessage()); initialized = true; }
    }
    else if(m.t === 'hello' && host){
      acceptClient(m);
    }
    else if(m.t === 'welcome' && !host){
      if(m.to && me && m.to !== me.id) return;
      if(m.id) me.id = m.id;
      hostSeenAt = Date.now();
      const wasRoom = room;
      room = true;
      settleWelcome({ ok:true });
      if(!wasRoom) startHeartbeat();
      // 房主会在 welcome 后立刻发送 state；有赛道信息时再打开游戏与大厅，避免空白闪现。
      if(trackId){ openFrame(); lobby(); }
    }
    else if(m.t === 'ready' && host){
      const p = players.find(x => x.id === m.id);
      if(p){ p.seen = Date.now(); const v = !!m.ready; if(p.ready !== v){ p.ready = v; publish(); } }
    }
    else if(m.t === 'boot' && host){
      const p = players.find(x => x.id === m.id);
      if(p){ p.seen = Date.now(); if(!p.boot){ p.boot = true; publish(); } }
    }
    else if(m.t === 'game'){
      if(!me || m.from !== me.id) toGame({ source:'f1mp', type:'game', from:m.from, data:m.data });
      if(host){
        if(transport === 'p2p'){
          for(const [id, c] of peers) if(id !== m.from && c.open) try { c.send(JSON.stringify(m)); } catch(_) {}
        } else if(transport === 'relay'){
          publishRaw(JSON.stringify(m));
        }
      }
    }
    else if(m.t === 'countdown' && !host){
      started = true;
      root.replaceChildren();
      toGame({ source:'f1mp', type:'countdown', seconds:3, seq:m.seq });
    }
    else if(m.t === 'returnToLobby' && host){
      returnToLobby();
    }
    else if(m.t === 'lobby' && !host){
      started = false;
      toGame({ source:'f1mp', type:'lobby' });
      if(room) lobby();
    }
    else if(m.t === 'closed'){
      if(host){
        const p = players.find(x => x.id === m.id);
        if(p && !p.isHost){
          players = players.filter(x => x.id !== m.id);
          imGuests.delete(m.id);
          publish();
        }
      } else {
        exitRoom(false);
        notice('房主已离开，房间关闭');
      }
    }
    else if(m.t === 'rename' && host){
      const p = players.find(x => x.id === m.id);
      if(p){ p.seen = Date.now(); const n = String(m.name || '').trim().slice(0, 12); if(n && p.name !== n){ p.name = n; publish(); } }
    }
    else if(m.t === 'reject'){
      if(m.to && me && m.to !== me.id) return;
      const reason = m.reason || '无法加入';
      if(pendingWelcome) settleWelcome({ ok:false, reason, hard:true });
      else if(room){ exitRoom(false); notice(reason); }
    }
  }
  function startRace(){
    if(!host || started || !players.length || players.some(p => !p.ready || !p.boot)) return;
    started = true;
    root.replaceChildren();
    const n = ++seq;
    toGame({ source:'f1mp', type:'countdown', seconds:3, seq:n });
    send({ t:'countdown', seq:n });
  }
  function returnToLobby(){
    if(!host || !room || !started) return;
    started = false;
    players.forEach(p => { p.ready = false; });
    toGame({ source:'f1mp', type:'lobby' });
    publishRaw(JSON.stringify({ t:'lobby' }));
    publish();
  }

  // ---------- MQTT 中继（MQTT over WebSocket） ----------
  function mqttConnect(broker, timeoutMs){
    return new Promise((resolve, reject) => {
      if(!window.mqtt) return reject(new Error('中继组件未加载'));
      let settled = false;
      const options = {
        clientId: 'shf1_' + Math.random().toString(16).slice(2, 12),
        clean: true, keepalive: 25, connectTimeout: 8000, reconnectPeriod: 0, protocolVersion: 4
      };
      if(broker.username) options.username = String(broker.username);
      if(broker.password) options.password = String(broker.password);
      const client = window.mqtt.connect(broker.url, options);
      const timer = setTimeout(() => finish(new Error('连接中继服务器超时')), timeoutMs || 9000);
      function finish(err){
        if(settled) return;
        settled = true;
        clearTimeout(timer);
        if(err){ try { client.removeAllListeners(); client.end(true); } catch(_) {} reject(err); }
        else resolve(client);
      }
      client.on('connect', () => finish());
      client.on('error', e => finish(e || new Error('连接中继服务器失败')));
      client.on('close', () => finish(new Error('连接中继服务器被关闭')));
    });
  }
  function mqttSubscribe(client, topic){
    return new Promise((resolve, reject) => {
      client.subscribe(topic, { qos:0 }, err => err ? reject(err) : resolve());
    });
  }
  function onRelayMessage(topic, payload){
    if(!topics) return;
    if(host ? topic !== topics.c2h : topic !== topics.h2c) return;
    let m; try { m = JSON.parse(String(payload)); } catch(_) { return; }
    if(!m || typeof m.t !== 'string') return;
    if(host){ if(me && m.id === me.id) return; hostHandle(m); }
    else { hostSeenAt = Date.now(); applyMessage(m); }
  }
  function hostHandle(m){
    const p = players.find(x => x.id === m.id);
    if(p) p.seen = Date.now();
    if(m.t === 'hello') acceptClient(m);
    else if(m.t === 'hb') { /* 心跳只用于刷新在线时间 */ }
    else applyMessage(m);
  }
  function acceptClient(m){
    const name = String(m.name || '').trim().slice(0, 12) || '车手';
    const reply = obj => { if(m.conn) sendTo(m.conn, obj); else send(obj); };
    let p = players.find(x => x.id === m.id);
    if(p){
      p.name = name; p.seen = Date.now();
      if(transport === 'p2p' && m.conn) peers.set(p.id, m.conn);
      reply({ t:'welcome', id:p.id, to:p.id });
      publish();
      return;
    }
    if(started){ reply({ t:'reject', reason:'比赛已经开始', to:m.id }); return; }
    const slot = freeSlot();
    if(slot < 0){ reply({ t:'reject', reason:'房间已满（最多 4 人）', to:m.id }); return; }
    p = assignPlayer(name, false);
    p.id = m.id; p.slot = slot; p.seen = Date.now();
    players.push(p);
    if(transport === 'p2p' && m.conn) peers.set(p.id, m.conn);
    reply({ t:'welcome', id:p.id, to:p.id });
    publish();
  }
  function startHeartbeat(){
    if(heartbeatTimer){ clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if(transport !== 'relay' && transport !== 'im') return;
    heartbeatTimer = setInterval(() => {
      if(!room) return;
      if(me) publishRaw(JSON.stringify({ t:'hb', id: me.id }));
      if(host){ if(transport === 'relay') pruneStalePlayers(); return; }
      if(transport === 'im'){
        if(hostSeenAt && Date.now() - hostSeenAt > 12000){
          const t = tokenSeq;
          exitRoom(false);
          if(t === tokenSeq) notice('与房主的连接已中断，房间已关闭。');
        }
        return;
      }
      if(mqttClient && mqttClient.connected && hostSeenAt && Date.now() - hostSeenAt > 12000){
        const t = tokenSeq;
        exitRoom(false);
        if(t === tokenSeq) notice('与房主的连接已中断，房间已关闭。');
      }
    }, 2500);
  }
  function pruneStalePlayers(){
    if(!host || transport !== 'relay') return;
    const now = Date.now();
    const keep = players.filter(p => (me && p.id === me.id) || !p.seen || now - p.seen < 15000);
    if(keep.length !== players.length){ players = keep; publish(); }
  }
  function createInternet(name, chosenMode, chosenLaps){
    const token = ++tokenSeq;
    cleanup();
    transport = 'relay'; host = true; mode = chosenMode === 'laps' ? 'laps' : 'free';
    laps = normalizeLaps(chosenLaps); trackId = currentTrack(); roomCode = '';
    waitingCard('正在创建互联网房间…', '正在加载中继组件…');
    loadScript('./mqtt.min.js', () => !!window.mqtt).then(() => {
      if(token !== tokenSeq) return;
      createRelayHost(name, token);
    }).catch(e => {
      if(token !== tokenSeq) return;
      cleanup();
      failCard('无法创建互联网房间', e.message || '中继组件加载失败', [
        { label:'重试', run:() => createInternet(name, mode, laps) },
        { label:'改用 P2P 直连', run:() => createP2PHost(name, mode, laps) }
      ]);
    });
  }
  async function createRelayHost(name, token){
    let lastError = '没有可用的中继服务器';
    for(const broker of RELAY_BROKERS){
      if(token !== tokenSeq) return;
      setWaiting('正在连接 ' + broker.name + '…');
      let client = null;
      try {
        client = await mqttConnect(broker, 9000);
        if(token !== tokenSeq){ endMqttClient(client); return; }
        const code = randomCode();
        const t = relayTopics(code);
        await mqttSubscribe(client, t.c2h);
        if(token !== tokenSeq){ endMqttClient(client); return; }
        mqttClient = client; topics = t; roomCode = code; brokerLabel = broker.name;
        client.options.reconnectPeriod = 1500;
        client.on('message', (topic, payload) => { if(token !== tokenSeq) return; onRelayMessage(topic, payload); });
        client.on('error', () => { if(token === tokenSeq && room) message('中继连接异常，正在自动重连…'); });
        client.on('offline', () => { if(token === tokenSeq && room) message('中继连接中断，正在自动重连…'); });
        client.on('connect', () => { if(token === tokenSeq && room) message(''); });
        me = assignPlayer(name, true); players = [me]; room = true;
        openFrame(); lobby(); publish(); startHeartbeat();
        return;
      } catch(e) {
        lastError = e && e.message ? e.message : '连接失败';
        if(client) endMqttClient(client);
        if(mqttClient === client) mqttClient = null;
      }
    }
    if(token !== tokenSeq) return;
    cleanup();
    failCard('互联网房间创建失败', '无法连接中继服务器（' + lastError + '）。请检查网络后重试，或改用 P2P 直连创建。', [
      { label:'重试', run:() => createInternet(name, mode, laps) },
      { label:'改用 P2P 直连', run:() => createP2PHost(name, mode, laps) }
    ]);
  }
  function joinInternet(name, code){
    if(!/^\d{6}$/.test(code)){ message('请输入 6 位数字房间码'); return; }
    const token = ++tokenSeq;
    cleanup();
    transport = 'relay'; host = false; mode = 'free'; laps = 3; trackId = ''; roomCode = code;
    waitingCard('正在加入互联网房间…', '正在加载中继组件…');
    loadScript('./mqtt.min.js', () => !!window.mqtt).then(() => {
      if(token !== tokenSeq) return;
      joinRelay(name, code, token);
    }).catch(() => {
      if(token !== tokenSeq) return;
      joinP2PFallback(name, code, token, '中继组件不可用');
    });
  }
  async function joinRelay(name, code, token){
    let reason = '';
    let hard = false;
    for(const broker of RELAY_BROKERS){
      if(token !== tokenSeq) return;
      setWaiting('正在连接 ' + broker.name + '…');
      let client = null;
      try {
        client = await mqttConnect(broker, 9000);
        if(token !== tokenSeq){ endMqttClient(client); return; }
        const t = relayTopics(code);
        mqttClient = client; topics = t; brokerLabel = broker.name;
        client.options.reconnectPeriod = 1500;
        client.on('message', (topic, payload) => { if(token !== tokenSeq) return; onRelayMessage(topic, payload); });
        client.on('error', () => { if(token === tokenSeq && room) message('中继连接异常，正在自动重连…'); });
        client.on('offline', () => { if(token === tokenSeq && room) message('中继连接中断，正在自动重连…'); });
        client.on('connect', () => {
          if(token !== tokenSeq) return;
          hostSeenAt = Date.now();
          // 重连后重新报到，房主若已清理离线玩家会按空闲座位重新接纳。
          if(room && !host && me) publishRaw(JSON.stringify({ t:'hello', id: me.id, name: me.name }));
        });
        await mqttSubscribe(client, t.h2c);
        if(token !== tokenSeq){ endMqttClient(client); return; }
        me = assignPlayer(name, false);
        hostSeenAt = Date.now();
        setWaiting('等待房主响应…');
        const result = await waitForWelcome(client, t, me, 7000);
        if(token !== tokenSeq){ endMqttClient(client); return; }
        if(result.ok) return;
        reason = result.reason || '未找到房主';
        hard = !!result.hard;
        if(hard) break;
        endMqttClient(client); mqttClient = null; hostSeenAt = 0; me = null; room = false;
      } catch(e) {
        reason = e && e.message ? e.message : '连接失败';
        if(client) endMqttClient(client);
        mqttClient = null;
      }
      if(hard) break;
    }
    if(token !== tokenSeq) return;
    cleanup();
    if(hard){
      failCard('无法加入房间', reason, [
        { label:'重试', run:() => joinInternet(name, code) }
      ]);
      return;
    }
    joinP2PFallback(name, code, token, reason);
  }
  function joinP2PFallback(name, code, token, reason){
    if(token !== tokenSeq) return;
    cleanup();
    transport = 'p2p'; host = false; roomCode = code;
    setWaiting('中继未找到房主，正在尝试 P2P 直连…');
    loadScript('./peerjs.min.js', () => !!window.Peer).then(() => {
      if(token !== tokenSeq) return;
      startP2PJoin(name, code, token, reason);
    }).catch(e => {
      if(token !== tokenSeq) return;
      cleanup();
      failCard('加入失败', (reason ? reason + '；' : '') + (e.message || 'P2P 组件加载失败'), [
        { label:'重试', run:() => joinInternet(name, code) }
      ]);
    });
  }
  function startP2PJoin(name, code, token, relayReason){
    const p = new window.Peer(undefined, peerOptions);
    peer = p;
    let settled = false;
    const timer = setTimeout(() => {
      if(settled) return;
      settled = true;
      failJoinP2P('P2P 连接超时');
    }, 15000);
    const failJoinP2P = msg => {
      if(token !== tokenSeq) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      failCard('加入失败', '房间 ' + code + ' 无法连接：' + msg + '。' + (relayReason ? '（中继：' + relayReason + '）' : '') + ' 请确认房主还在房间、房间码正确，并与房主使用相同版本。', [
        { label:'重试', run:() => joinInternet(name, code) }
      ]);
    };
    p.on('open', () => {
      if(token !== tokenSeq){ try { p.destroy(); } catch(_) {} return; }
      const c = p.connect('shf1-' + code, { reliable:true });
      peers.set('host', c);
      c.on('open', () => {
        if(token !== tokenSeq || settled) return;
        settled = true; clearTimeout(timer);
        me = assignPlayer(name, false);
        host = false; transport = 'p2p'; brokerLabel = 'P2P 直连';
        try { c.send(JSON.stringify({ t:'hello', id: me.id, name: me.name })); } catch(_) {}
        room = true;
        // 赛道/玩家列表由房主的 state 消息下发后再打开游戏页，避免用空赛道提前建 iframe。
      });
      c.on('data', applyMessage);
      c.on('close', () => { if(token === tokenSeq && room && !host){ exitRoom(false); notice('与房主断开连接'); } });
    });
    p.on('error', e => {
      if(token !== tokenSeq || settled) return;
      if(e.type === 'peer-unavailable'){ failJoinP2P('找不到房主（房间码可能已失效）'); return; }
      failJoinP2P(peerErrorText(e));
    });
  }
  function createP2PHost(name, chosenMode, chosenLaps){
    const token = ++tokenSeq;
    cleanup();
    transport = 'p2p'; host = true; mode = chosenMode === 'laps' ? 'laps' : 'free';
    laps = normalizeLaps(chosenLaps); trackId = currentTrack();
    waitingCard('正在创建 P2P 房间…', '正在连接 PeerJS 公共信令…');
    loadScript('./peerjs.min.js', () => !!window.Peer).then(() => {
      if(token !== tokenSeq) return;
      let tries = 0;
      const openRoom = () => {
        if(token !== tokenSeq) return;
        roomCode = randomCode();
        const p = new window.Peer('shf1-' + roomCode, peerOptions);
        peer = p;
        let opened = false, failed = false;
        const openGuard = setTimeout(() => {
          if(token !== tokenSeq || opened || failed) return;
          failed = true;
          cleanup();
          failCard('创建失败', '连接 PeerJS 信令服务器超时。请检查网络，或改用中继创建。', [
            { label:'重试', run:() => createInternet(name, mode, laps) },
            { label:'改用 P2P 直连', run:() => createP2PHost(name, mode, laps) }
          ]);
        }, 15000);
        p.on('open', () => {
          if(token !== tokenSeq){ try { p.destroy(); } catch(_) {} return; }
          opened = true;
          clearTimeout(openGuard);
          me = assignPlayer(name, true); players = [me]; room = true; host = true; transport = 'p2p';
          openFrame(); lobby(); publish(); startHeartbeat();
        });
        p.on('connection', c => {
          c.on('data', d => {
            let m; try { m = JSON.parse(d); } catch(_) { return; }
            if(!m || typeof m.t !== 'string') return;
            m.conn = c;
            if(!m.id) m.id = peersKey(c);
            if(me && m.id === me.id) return;
            hostHandle(m);
          });
          c.on('close', () => {
            const id = peersKey(c);
            if(id){ peers.delete(id); players = players.filter(x => x.id !== id); if(room) publish(); }
          });
          c.on('error', e => message('玩家连接异常：' + peerErrorText(e)));
        });
        p.on('error', e => {
          if(token !== tokenSeq || failed) return;
          if(e.type === 'unavailable-id' && tries < 4){
            tries++;
            clearTimeout(openGuard);
            try { p.destroy(); } catch(_) {}
            if(peer === p) peer = null;
            openRoom();
            return;
          }
          if(!opened){
            failed = true;
            clearTimeout(openGuard);
            cleanup();
            failCard('创建失败', peerErrorText(e), [
              { label:'重试', run:() => createInternet(name, mode, laps) },
              { label:'改用 P2P 直连', run:() => createP2PHost(name, mode, laps) }
            ]);
          } else if(room){
            message('P2P 连接异常：' + peerErrorText(e));
          }
        });
        p.on('disconnected', () => {
          if(token !== tokenSeq || !room) return;
          message('信令连接中断，正在重连…');
          setTimeout(() => { if(token === tokenSeq && peer === p && !p.destroyed) try { p.reconnect(); } catch(_) {} }, 1500);
        });
        p.on('close', () => { if(token === tokenSeq && room){ exitRoom(false); notice('房间已关闭'); } });
      };
      openRoom();
    }).catch(e => {
      if(token !== tokenSeq) return;
      cleanup();
      failCard('创建失败', e.message || 'PeerJS 加载失败', [
        { label:'重试', run:() => createInternet(name, mode, laps) }
      ]);
    });
  }
  function peersKey(c){ for(const [id, v] of peers) if(v === c) return id; return ''; }

  // ---------- 内置 EasyTier 虚拟局域网（Android，无需注册/逐台授权） ----------
  function waitVirtualLanReady(token, timeoutMs){
    return new Promise((resolve, reject) => {
      const end = Date.now() + (timeoutMs || 60000);
      const tick = () => {
        if(token !== tokenSeq){ resolve(null); return; }
        if(!window.DshLan || !DshLan.virtualLanState){ reject(new Error('当前版本不支持内置联机')); return; }
        let st = null;
        try { st = JSON.parse(DshLan.virtualLanState()); } catch(_) {}
        if(st && st.state === 'ready'){ resolve(st); return; }
        if(st && st.state === 'error'){ reject(new Error(st.error || '内置联机启动失败')); return; }
        if(Date.now() >= end){ reject(new Error('内置联机启动超时')); return; }
        setWaiting(st && st.state === 'permission' ? '请在系统弹窗中允许 VPN，然后等待连接…' : '正在初始化内置虚拟局域网…');
        setTimeout(tick, 300);
      };
      tick();
    });
  }
  function startVlanWatch(token){
    if(vlanWatchTimer){ clearInterval(vlanWatchTimer); vlanWatchTimer = null; }
    if(!window.DshLan || !DshLan.virtualLanState) return;
    vlanWatchTimer = setInterval(() => {
      if(token !== tokenSeq || !room || lanMode !== 'virtual') return;
      let st = null;
      try { st = JSON.parse(DshLan.virtualLanState()); } catch(_) { return; }
      if(!st || st.state === 'ready' || st.state === 'permission' || st.state === 'starting') return;
      if(st.state === 'error' || st.state === 'stopped'){
        const reason = st.error || (st.state === 'stopped' ? 'VPN 已关闭' : '内置联机已断开');
        exitRoom(false);
        notice('内置联机已断开：' + reason);
      }
    }, 2000);
  }
  function isValidVirtualLanHostIp(ip){
    const m = /^10\.233\.233\.(\d{1,3})$/.exec(String(ip || ''));
    if(!m) return false;
    const n = Number(m[1]);
    return n >= 1 && n <= 254;
  }
  function parseRoomServicePort(value){
    const n = Number(value);
    return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : 0;
  }
  function parseRoomDirectoryPort(rec){
    if(!rec || rec.port === undefined || rec.port === null || rec.port === '') return DEFAULT_ROOM_SERVICE_PORT;
    return parseRoomServicePort(rec.port);
  }
  // ---------- EMQX Serverless room directory ----------
  function roomDirectoryBroker(){
    const override = window.F1_ROOM_DIRECTORY_BROKER;
    return override && override.url ? override : RELAY_BROKERS[0];
  }
  function roomDirectoryTopicFor(code){ return ROOM_DIRECTORY_PREFIX + String(code); }
  function roomDirectoryPayload(code, hostIp, hostPort){
    const now = Date.now();
    return JSON.stringify({
      v:1,
      code:String(code),
      hostIp,
      port:normalizePublishedRoomPort(hostPort),
      at:now,
      expiresAt:now + ROOM_DIRECTORY_TTL_MS
    });
  }
  function normalizePublishedRoomPort(hostPort){
    return parseRoomServicePort(hostPort) || DEFAULT_ROOM_SERVICE_PORT;
  }
  function parseRoomDirectoryRecord(payload){
    try {
      const rec = JSON.parse(String(payload || ''));
      return rec && rec.v === 1 ? rec : null;
    } catch(_) { return null; }
  }
  function roomDirectoryError(message, code, hard){
    const e = new Error(message);
    e.code = code || 'directory_error';
    e.hard = !!hard;
    return e;
  }
  function loadMqttForDirectory(){
    return loadScript('./mqtt.min.js', () => !!window.mqtt);
  }
  function clearRoomDirectory(client, topic){
    if(!client) return;
    let finished = false;
    const finish = () => {
      if(finished) return;
      finished = true;
      try { client.removeAllListeners(); client.end(true); } catch(_) {}
    };
    try { client.publish(topic, '', { retain:true, qos:1 }, finish); } catch(_) { finish(); }
    setTimeout(finish, 700);
  }
  function publishRoomDirectoryRecord(token){
    const client = roomDirectoryClient;
    if(!client || !roomDirectoryPublishing || token !== tokenSeq) return false;
    if(!roomCode || !roomHostIp || !client.connected) return false;
    try {
      client.publish(roomDirectoryTopicFor(roomCode), roomDirectoryPayload(roomCode, roomHostIp, roomHostPort), { retain:true, qos:1 }, () => {});
      return true;
    } catch(_) { return false; }
  }
  function startRoomDirectoryHost(token){
    if(token !== tokenSeq || !host || !roomCode || !roomHostIp || !roomDirectoryClient) return;
    roomDirectoryTopic = roomDirectoryTopicFor(roomCode);
    roomDirectoryPublishing = true;
    roomDirectoryActive = true;
    if(roomDirectoryTimer){ clearInterval(roomDirectoryTimer); roomDirectoryTimer = null; }
    publishRoomDirectoryRecord(token);
    roomDirectoryTimer = setInterval(() => {
      if(token !== tokenSeq) return;
      publishRoomDirectoryRecord(token);
    }, ROOM_DIRECTORY_HEARTBEAT_MS);
  }
  function directoryProbe(client, code, timeoutMs){
    return new Promise((resolve, reject) => {
      const topic = roomDirectoryTopicFor(code);
      let settled = false;
      const timer = setTimeout(() => finish(null), timeoutMs);
      function onMessage(t, payload){
        if(t !== topic) return;
        finish(parseRoomDirectoryRecord(payload));
      }
      function finish(record, error){
        if(settled) return;
        settled = true;
        clearTimeout(timer);
        try { client.removeListener('message', onMessage); } catch(_) {}
        try { client.unsubscribe(topic, () => {}); } catch(_) {}
        if(error) reject(error); else resolve(record);
      }
      client.on('message', onMessage);
      try {
        client.subscribe(topic, { qos:0 }, err => {
          if(err) finish(null, err instanceof Error ? err : new Error(String(err)));
        });
      } catch(e) { finish(null, e); }
    });
  }
  async function pickRoomDirectoryCode(client, token){
    for(let i = 0; i < 20; i++){
      if(token !== tokenSeq) return '';
      if(!client.connected) throw roomDirectoryError('房间目录连接已断开', 'directory_offline');
      const code = randomCode();
      const rec = await directoryProbe(client, code, 1200);
      if(token !== tokenSeq) return '';
      if(!rec || !rec.expiresAt || rec.expiresAt <= Date.now()) return code;
    }
    throw roomDirectoryError('暂时没有可用房间号，请重试');
  }
  function directoryLookup(code, token, timeoutMs){
    return loadMqttForDirectory().then(() => {
      if(token !== tokenSeq) throw roomDirectoryError('已取消', 'cancelled', true);
      return mqttConnect(roomDirectoryBroker(), 9000);
    }).then(client => new Promise((resolve, reject) => {
      let settled = false;
      const topic = roomDirectoryTopicFor(code);
      const timer = setTimeout(() => finish(roomDirectoryError('房间不存在或已过期', 'not_found')), timeoutMs || ROOM_DIRECTORY_LOOKUP_TIMEOUT_MS);
      function onMessage(t, payload){
        if(t !== topic) return;
        const rec = parseRoomDirectoryRecord(payload);
        const port = parseRoomDirectoryPort(rec);
        if(!rec || String(rec.code) !== String(code) || !isValidVirtualLanHostIp(rec.hostIp) || !port){
          finish(roomDirectoryError('房间目录记录无效', 'invalid_record'));
          return;
        }
        if(!rec.expiresAt || Number(rec.expiresAt) <= Date.now()){
          finish(roomDirectoryError('房间不存在或已过期', 'not_found'));
          return;
        }
        finish(null, Object.assign({}, rec, { port }));
      }
      function finish(err, rec){
        if(settled) return;
        settled = true;
        clearTimeout(timer);
        try { client.removeListener('message', onMessage); } catch(_) {}
        try { client.removeAllListeners(); } catch(_) {}
        try { client.end(true); } catch(_) {}
        if(err) reject(err); else resolve(rec);
      }
      client.on('message', onMessage);
      try {
        client.subscribe(topic, { qos:0 }, err => {
          if(err) finish(roomDirectoryError('房间目录订阅失败', 'directory_error'));
        });
      } catch(e) { finish(roomDirectoryError(e.message || '房间目录订阅失败', 'directory_error')); }
      if(token !== tokenSeq) finish(roomDirectoryError('已取消', 'cancelled', true));
    }));
  }
  function startNativeVirtualLan(code, host, hostIp){
    if(window.DshLan && DshLan.startVirtualLanAt){
      DshLan.startVirtualLanAt(code, host, hostIp);
      return;
    }
    throw new Error('当前客户端版本过旧，不支持内置联机');
  }
  function startNativeRoomHost(){
    if(!window.DshLan) return Promise.reject(new Error('当前容器不支持局域网'));
    if(DshLan.startHostAsync && DshLan.hostState){
      let first;
      try { first = JSON.parse(DshLan.startHostAsync()); }
      catch(e){ return Promise.reject(new Error(e.message || '本机房间服务启动失败')); }
      if(first && first.state === 'ready') return Promise.resolve(first);
      if(first && (first.state === 'error' || first.state === 'stopped' || !first.ok)){
        return Promise.reject(new Error(first.error || '本机房间服务启动失败'));
      }
      return new Promise((resolve, reject) => {
        const end = Date.now() + 25000;
        const tick = () => {
          let st = null;
          try { st = JSON.parse(DshLan.hostState()); } catch(_) {}
          if(st && st.state === 'ready'){ resolve(st); return; }
          if(st && (st.state === 'error' || st.state === 'stopped')){
            reject(new Error(st.error || '本机房间服务已停止')); return;
          }
          if(Date.now() >= end){ reject(new Error('本机房间服务启动超时')); return; }
          setTimeout(tick, 100);
        };
        tick();
      });
    }
    return new Promise((resolve, reject) => {
      try {
        const info = JSON.parse(DshLan.startHost());
        if(!info || !info.ok) throw new Error(info && info.error || '本机房间服务启动失败');
        resolve(info);
      } catch(e) { reject(new Error(e.message || '本机房间服务启动失败')); }
    });
  }
  function randomVirtualHostIp(){
    return '10.233.233.' + String(10 + Math.floor(Math.random() * 231));
  }
  function openVirtualHostSocket(name, token, info, retry){
    setWaiting('连接本机房间服务…');
    let connected = false;
    const guard = setTimeout(() => {
      if(token !== tokenSeq || connected) return;
      cleanup();
      failCard('无法创建房间', '无法连接本机房间服务。', [
        { label:'重试', run:retry }
      ]);
    }, 10000);
    const socket = new WebSocket(info.localUrl);
    ws = socket;
    socket.onopen = () => {
      if(token !== tokenSeq || ws !== socket) return;
      connected = true; clearTimeout(guard);
      me = assignPlayer(name, true); players = [me]; room = true;
      openFrame(); startRoomDirectoryHost(token); lobby(); publish();
      startVlanWatch(token);
    };
    socket.onmessage = e => {
      if(token !== tokenSeq || ws !== socket) return;
      applyMessage(e.data);
      // Android 玩家发来的 game 消息由本机中继转发给其他 Android 客户端；
      // 房主还要把它镜像给通过腾讯 IM 进来的网页玩家。
      if(host && lanMode === 'virtual' && imState === 'ready'){
        let m; try { m = JSON.parse(e.data); } catch(_) {}
        if(m && m.t === 'game') imBroadcastToGuests(e.data);
      }
    };
    socket.onerror = () => { if(token === tokenSeq && ws === socket && room) message('内置联机房间服务连接失败'); };
    socket.onclose = () => {
      if(token !== tokenSeq || ws !== socket) return;
      clearTimeout(guard);
      ws = null;
      if(room){ exitRoom(false); notice('内置联机房间服务已断开'); }
      else if(!connected){
        cleanup();
        failCard('无法创建房间', '无法连接本机房间服务。', [{ label:'重试', run:retry }]);
      }
    };
  }
  function connectVirtualJoin(name, code, hostIp, hostPort, token, retry){
    setWaiting('正在连接房主…');
    let opened = false;
    const guard = setTimeout(() => {
      if(token !== tokenSeq || room) return;
      cleanup();
      failCard('无法加入房间', '连接房主超时，请确认房间码和房主状态。', [
        { label:'重试', run:retry }
      ]);
    }, 15000);
    me = assignPlayer(name, false);
    const socket = new WebSocket('ws://' + hostIp + ':' + hostPort);
    ws = socket;
    socket.onopen = () => {
      if(token !== tokenSeq || ws !== socket) return;
      opened = true;
      waitForReply(() => {
        if(socket.readyState === 1) socket.send(JSON.stringify({ t:'hello', id: me.id, name: me.name }));
      }, 7000).then(result => {
        if(token !== tokenSeq || ws !== socket) return;
        if(result.ok){ clearTimeout(guard); startVlanWatch(token); return; }
        clearTimeout(guard);
        cleanup();
        failCard('无法加入房间', result.reason || '房主没有响应', [
          { label:'重试', run:retry }
        ]);
      });
    };
    socket.onmessage = e => { if(token === tokenSeq && ws === socket) applyMessage(e.data); };
    socket.onerror = () => { if(token === tokenSeq && ws === socket && room) message('内置联机连接异常'); };
    socket.onclose = () => {
      if(token !== tokenSeq || ws !== socket) return;
      clearTimeout(guard);
      ws = null;
      if(room){ beginVirtualReconnect(token); return; }
      const reason = opened ? '房主没有响应，请确认房间码和房主状态。' : '连不上房主，请确认房间码和房主状态。';
      cleanup();
      failCard('无法加入房间', reason, [
        { label:'重试', run:retry }
      ]);
    };
  }
  function createVirtualHost(name, chosenMode, chosenLaps){
    if(!window.DshLan || !DshLan.startVirtualLanAt || !DshLan.virtualLanState){
      message('当前客户端不支持内置联机'); return;
    }
    const token = ++tokenSeq;
    cleanup();
    transport = 'lan'; lanMode = 'virtual'; host = true;
    mode = chosenMode === 'laps' ? 'laps' : 'free';
    laps = normalizeLaps(chosenLaps); trackId = currentTrack(); brokerLabel = '内置虚拟局域网';
    roomCode = ''; roomHostIp = ''; roomHostPort = 0; roomDirectoryActive = false; roomDirectoryTopic = '';
    waitingCard('正在创建房间…', '正在连接房间目录…');
    loadMqttForDirectory().then(() => mqttConnect(roomDirectoryBroker(), 9000)).then(async client => {
      if(token !== tokenSeq){ endMqttClient(client); return; }
      roomDirectoryClient = client;
      client.options.reconnectPeriod = 2500;
      client.on('error', () => { if(token === tokenSeq && room) message('房间目录连接异常，正在自动重连…'); });
      client.on('offline', () => { if(token === tokenSeq && room) message('房间目录连接断开，正在自动重连…'); });
      client.on('connect', () => {
        if(token !== tokenSeq) return;
        if(room) message('');
        if(roomDirectoryPublishing && room) publishRoomDirectoryRecord(token);
      });
      try {
        setWaiting('正在分配房间号…');
        const code = await pickRoomDirectoryCode(client, token);
        if(token !== tokenSeq){ cleanup(); return; }
        roomCode = code;
        roomHostIp = randomVirtualHostIp();
        waitingCard('正在创建房间…', '房间码 ' + roomCode + '，准备启动 VPN…');
        let info;
        try {
          info = await startNativeRoomHost();
          if(!info.ok) throw new Error(info.error || '房间服务启动失败');
        } catch(e) {
          throw new Error(e.message || '房间服务启动失败');
        }
        roomHostPort = parseRoomServicePort(info.port) || DEFAULT_ROOM_SERVICE_PORT;
        startNativeVirtualLan(roomCode, true, roomHostIp);
        const st = await waitVirtualLanReady(token, 60000);
        if(token !== tokenSeq || !st) return;
        openVirtualHostSocket(name, token, info, () => createVirtualHost(name, mode, laps));
      } catch(e) {
        if(token !== tokenSeq) return;
        cleanup();
        failCard('无法创建房间', e.message || '房间创建失败', [
          { label:'重试', run:() => createVirtualHost(name, mode, laps) }
        ]);
      }
    }).catch(e => {
      if(token !== tokenSeq) return;
      cleanup();
      failCard('无法创建房间', e.message || '无法连接房间目录', [
        { label:'重试', run:() => createVirtualHost(name, mode, laps) }
      ]);
    });
  }
  function joinVirtualRoom(name, code){
    if(!/^\d{6}$/.test(code)){ message('请输入 6 位数字房间码'); return; }
    if(!window.DshLan || !DshLan.startVirtualLanAt || !DshLan.virtualLanState){
      message('当前客户端不支持内置联机'); return;
    }
    const token = ++tokenSeq;
    cleanup();
    transport = 'lan'; lanMode = 'virtual'; host = false;
    roomCode = code; roomHostIp = ''; roomHostPort = 0; roomDirectoryActive = false;
    mode = 'free'; laps = 3; trackId = ''; brokerLabel = '内置虚拟局域网';
    waitingCard('正在加入房间…', '正在查询房间目录…');
    directoryLookup(code, token, ROOM_DIRECTORY_LOOKUP_TIMEOUT_MS).then(rec => {
      if(token !== tokenSeq) return;
      roomHostIp = String(rec.hostIp); roomHostPort = rec.port; roomDirectoryActive = true;
      waitingCard('正在加入房间…', '房间码 ' + code + '，准备启动 VPN…');
      startNativeVirtualLan(code, false, roomHostIp);
      return waitVirtualLanReady(token, 60000).then(st => {
        if(token !== tokenSeq || !st) return;
        connectVirtualJoin(name, code, roomHostIp, roomHostPort, token, () => joinVirtualRoom(name, code));
      });
    }).catch(e => {
      if(token !== tokenSeq) return;
      cleanup();
      failCard('无法加入房间', e.message || '房间目录查询失败', [
        { label:'重试', run:() => joinVirtualRoom(name, code) }
      ]);
    });
  }
  function beginVirtualReconnect(token){
    if(token !== tokenSeq || host || !room || transport !== 'lan' || lanMode !== 'virtual') return;
    if(virtualReconnecting) return;
    virtualReconnecting = true;
    virtualReconnectAttempts = 0;
    virtualReconnectNotFound = 0;
    virtualReconnectStartedAt = Date.now();
    waitingCard('连接已断开，正在重新连接…', '正在重新查询房间目录中的房主 IP…');
    scheduleVirtualReconnect(token, 0);
  }
  function scheduleVirtualReconnect(token, delay){
    if(token !== tokenSeq || !virtualReconnecting) return;
    if(virtualReconnectTimer) clearTimeout(virtualReconnectTimer);
    virtualReconnectTimer = setTimeout(() => {
      virtualReconnectTimer = null;
      attemptVirtualReconnect(token);
    }, delay);
  }
  function failVirtualReconnect(token, message, code, name){
    if(token !== tokenSeq) return;
    virtualReconnecting = false;
    cleanup();
    failCard('连接已断开', message, [
      { label:'重试', run:() => joinVirtualRoom(name, code) }
    ]);
  }
  async function attemptVirtualReconnect(token){
    if(token !== tokenSeq || !room || !virtualReconnecting) return;
    const code = roomCode;
    const name = me && me.name ? me.name : '车手';
    try {
      setWaiting('正在重新查询房间目录中的房主 IP…');
      const rec = await directoryLookup(code, token, ROOM_DIRECTORY_LOOKUP_TIMEOUT_MS);
      if(token !== tokenSeq || !virtualReconnecting) return;
      roomHostIp = String(rec.hostIp);
      roomHostPort = rec.port;
      roomDirectoryActive = true;
      virtualReconnectNotFound = 0;
      setWaiting('已找到房主，正在重新连接…');
      await reconnectVirtualJoinSocket(token, roomHostIp, roomHostPort);
      if(token !== tokenSeq || !virtualReconnecting) return;
      virtualReconnecting = false;
      virtualReconnectAttempts = 0;
      virtualReconnectStartedAt = 0;
      if(started) root.replaceChildren();
      else lobby();
      return;
    } catch(e) {
      if(token !== tokenSeq || !virtualReconnecting) return;
      const messageText = e && e.message ? e.message : '网络异常';
      if(e && e.code === 'not_found'){
        virtualReconnectNotFound++;
        if(virtualReconnectNotFound >= 3){
          failVirtualReconnect(token, '房间目录中找不到这个房间，房主可能已离开。', code, name);
          return;
        }
      } else if(e && e.hard){
        failVirtualReconnect(token, messageText, code, name);
        return;
      } else if(e && e.code === 'invalid_record'){
        failVirtualReconnect(token, '房间目录记录无效，请让房主重新创建房间。', code, name);
        return;
      }
      if(Date.now() - virtualReconnectStartedAt >= VIRTUAL_RECONNECT_WINDOW_MS){
        failVirtualReconnect(token, '自动重连超时，请检查网络后重试。', code, name);
        return;
      }
      virtualReconnectAttempts++;
      const delay = Math.min(VIRTUAL_RECONNECT_MAX_DELAY_MS, 1000 * Math.pow(2, Math.min(3, virtualReconnectAttempts - 1)));
      setWaiting('连接已断开，正在重试…第 ' + (virtualReconnectAttempts + 1) + ' 次');
      scheduleVirtualReconnect(token, delay);
    }
  }
  function reconnectVirtualJoinSocket(token, hostIp, hostPort){
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = new WebSocket('ws://' + hostIp + ':' + hostPort);
      ws = socket;
      const timer = setTimeout(() => finish(roomDirectoryError('重新连接房主超时')), 15000);
      function finish(err){
        if(settled) return;
        settled = true;
        clearTimeout(timer);
        if(err){
          if(ws === socket) ws = null;
          try { socket.onclose = null; socket.onmessage = null; socket.onerror = null; socket.onopen = null; socket.close(); } catch(_) {}
          reject(err);
        } else {
          resolve();
        }
      }
      socket.onopen = () => {
        if(token !== tokenSeq || ws !== socket){
          finish(roomDirectoryError('已取消', 'cancelled', true));
          return;
        }
        waitForReply(() => {
          if(socket.readyState === 1) socket.send(JSON.stringify({ t:'hello', id: me.id, name: me.name }));
        }, 7000).then(result => {
          if(token !== tokenSeq || ws !== socket) return;
          if(result.ok){ finish(null); return; }
          const err = roomDirectoryError(result.reason || '房主没有响应');
          if(result.hard) err.hard = true;
          finish(err);
        });
      };
      socket.onmessage = e => { if(token === tokenSeq && ws === socket) applyMessage(e.data); };
      socket.onerror = () => { if(token === tokenSeq && ws === socket) message('内置联机连接异常'); };
      socket.onclose = () => {
        if(token !== tokenSeq) return;
        if(ws === socket) ws = null;
        if(!settled){ finish(roomDirectoryError('连接房主已断开')); return; }
        if(room && !virtualReconnecting) beginVirtualReconnect(token);
      };
    });
  }
  // ---------- 局域网（Android 本机 WebSocket 中继，原有功能保持不变） ----------
  function createLan(name, chosenMode, chosenLaps){
    if(!window.DshLan){ message('当前容器不支持局域网'); return; }
    const token = ++tokenSeq;
    cleanup();
    transport = 'lan'; lanMode = 'wifi'; host = true; mode = chosenMode === 'laps' ? 'laps' : 'free';
    laps = normalizeLaps(chosenLaps); trackId = currentTrack(); brokerLabel = '局域网直连';
    waitingCard('正在启动局域网主机…', '正在准备本机房间服务…');
    startNativeRoomHost().then(info => {
      if(token !== tokenSeq) return;
      roomCode = info.address;
      waitingCard('正在启动局域网主机…', '地址 ' + info.address);
      let connected = false;
      const guard = setTimeout(() => {
        if(token !== tokenSeq || connected) return;
        cleanup();
        failCard('局域网启动失败', '无法连接本机中继服务。', [{ label:'重试', run:() => createLan(name, mode, laps) }]);
      }, 8000);
      ws = new WebSocket(info.localUrl);
      ws.onopen = () => {
        if(token !== tokenSeq) return;
        connected = true; clearTimeout(guard);
        me = assignPlayer(name, true); players = [me]; room = true;
        openFrame(); lobby(); publish();
      };
      ws.onmessage = e => { if(token === tokenSeq) applyMessage(e.data); };
      ws.onerror = () => { if(token === tokenSeq && room) message('局域网中继连接失败'); };
      ws.onclose = () => { if(token !== tokenSeq) return; clearTimeout(guard); if(room){ exitRoom(false); notice('局域网中继已断开'); } };
    }).catch(e => {
      if(token !== tokenSeq) return;
      cleanup();
      failCard('局域网启动失败', e.message || '本机房间服务启动失败', [
        { label:'重试', run:() => createLan(name, mode, laps) }
      ]);
    });
  }
  function joinLan(name, address){
    const m = address.match(/^([\w.:-]+):(\d{2,5})$/);
    if(!m){ message('请输入主机 IPv4:端口'); return; }
    const token = ++tokenSeq;
    cleanup();
    transport = 'lan'; lanMode = 'wifi'; host = false; roomCode = address; brokerLabel = '局域网直连';
    me = assignPlayer(name, false);
    waitingCard('正在连接局域网主机…', address);
    ws = new WebSocket('ws://' + address);
    ws.onopen = () => {
      if(token !== tokenSeq) return;
      waitForReply(() => ws.send(JSON.stringify({ t:'hello', id: me.id, name: me.name })), 7000).then(result => {
        if(token !== tokenSeq) return;
        if(result.ok) return;
        cleanup();
        failCard('无法加入局域网房间', result.reason || '房主没有响应', [
          { label:'重试', run:() => joinLan(name, address) }
        ]);
      });
    };
    ws.onmessage = e => { if(token === tokenSeq) applyMessage(e.data); };
    ws.onerror = () => { if(token === tokenSeq && room) message('局域网连接异常'); };
    ws.onclose = () => {
      if(token !== tokenSeq) return;
      if(room){ exitRoom(false); notice('与局域网房主的连接已断开'); return; }
      cleanup();
      failCard('连接失败', '无法连接局域网主机：请确认两台设备在同一 Wi-Fi，且地址和端口正确。', [
        { label:'重试', run:() => joinLan(name, address) }
      ]);
    };
  }
  function discover(){
    const out = document.getElementById('mp-found');
    if(!out) return;
    if(!window.DshLan){ out.textContent = '自动搜索仅 Android 设备支持；请输入主机 IP:端口。'; return; }
    try {
      const found = JSON.parse(DshLan.discover());
      out.innerHTML = found.length ? found.map(x => `<button class="mp-btn" data-address="${esc(x)}" type="button">加入 ${esc(x)}</button>`).join(' ') : '未发现主机，请手动输入 IP:端口。';
      out.querySelectorAll('[data-address]').forEach(b => b.onclick = () => {
        const input = document.getElementById('mp-address');
        const joinBtn = document.getElementById('mp-lan-join');
        if(input) input.value = b.dataset.address;
        if(joinBtn) joinBtn.click();
      });
    } catch(e) {
      out.textContent = '搜索失败：' + e.message;
    }
  }

  document.addEventListener('keydown', e => {
    if(e.key === 'Escape' && document.getElementById('mp-cancel-wait')){ e.preventDefault(); backToMpMenu(); }
  });
  function refreshRoomDirectoryOnResume(){
    if(host && roomDirectoryPublishing && !document.hidden) publishRoomDirectoryRecord(tokenSeq);
  }
  function ensureNativeVpnStoppedWhenIdle(){
    if(nativeIdleCleanupTimer) return;
    nativeIdleCleanupTimer = setInterval(() => {
      // While a room is opening or active, transport is non-empty. An idle
      // menu (or a page whose room state was lost) must never leave the
      // native VPN/foreground notification behind.
      if(room || transport) return;
      if(!window.DshLan || !DshLan.virtualLanState) return;
      let st = null;
      try { st = JSON.parse(DshLan.virtualLanState()); } catch(_) { return; }
      if(st && st.state && st.state !== 'stopped' && st.state !== 'error'){
        try { DshLan.stopVirtualLan(); } catch(_) {}
      }
    }, 3000);
  }
  ensureNativeVpnStoppedWhenIdle();
  window.addEventListener('pagehide', () => {
    if(!window.DshLan) return;
    if(transport === 'lan' && lanMode === 'virtual'){
      try { DshLan.stopVirtualLan(); } catch(_) {}
    }
    if(transport === 'lan' && host){
      try { DshLan.stopHost(); } catch(_) {}
    }
  });
  document.addEventListener('visibilitychange', () => { if(!document.hidden) refreshRoomDirectoryOnResume(); });
  window.addEventListener('online', refreshRoomDirectoryOnResume);
  document.getElementById('mp-entry').addEventListener('click', menu);
  const pendingImInvite = imInviteFromLocation();
  if(pendingImInvite){
    setTimeout(() => { try { joinImInvite(pendingImInvite); } catch(_) {} }, 0);
  }
  if(new URLSearchParams(location.search).get('f1test') === '1'){
    window.__F1MP = {
      get state(){
        return {
          imState, imStateMessage, room, host, transport, roomCode, started,
          imHasBuiltinSecret: !!imBuiltinSecret(),
          imDebugInbound, imDebugOutbound, imDebugLastSend, imUid, imHostUid,
          imGuests: Array.from(imGuests.keys()), players,
          imInvites: imInvites.map(x => ({ uid:x.uid, label:x.label, url:x.url })),
          me: me ? { id: me.id, name: me.name, isHost: me.isHost } : null
        };
      },
      joinImInvite, startImHost, imOpenSettings, imCreateInvite, imInviteNow,
      imCopyInvite, imShowInvite, imStopHost, imInviteFromLocation
    };
  }
})();
