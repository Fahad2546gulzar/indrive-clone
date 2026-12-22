const S = { token: localStorage.token, user: JSON.parse(localStorage.user || 'null') };
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => 'Rs ' + Number(n || 0).toLocaleString();
function logout() { localStorage.clear(); location.href = '/'; }
function guard(role) {
  if (!S.token || !S.user || S.user.role !== role) return logout();
  document.body.insertAdjacentHTML('afterbegin', `<div class="top"><div class="brand">in<b>Drive</b> web</div><div class="who"><span>${esc(S.user.name)} (${role})</span><button class="btn alt sm" onclick="logout()">Log out</button></div></div><div id="toast"></div>`);
}
function toast(m) { const t = $('#toast'); t.textContent = m; t.style.display = 'block'; clearTimeout(t.h); t.h = setTimeout(() => t.style.display = 'none', 3000); }
async function api(url, method = 'GET', body) {
  const r = await fetch('/api' + url, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + S.token }, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) return logout();
  if (!r.ok) { toast(d.error || 'Something went wrong'); throw new Error(d.error); }
  return d;
}
const connect = () => io({ auth: { token: S.token }, transports: ['websocket'] });
function initMap(id) {
  const m = L.map(id).setView([31.5204, 74.3587], 12);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '&copy; OpenStreetMap' }).addTo(m);
  return m;
}
const dot = (color, label) => L.divIcon({ className: '', html: `<div style="background:${color};color:#fff;border:3px solid #fff;box-shadow:0 1px 6px #0006;width:26px;height:26px;border-radius:50%;text-align:center;font:700 12px/20px sans-serif">${label}</div>`, iconSize: [26, 26], iconAnchor: [13, 13] });
const icons = { pick: dot('#2a9d4b', 'A'), drop: dot('#d8432f', 'B'), rider: dot('#17231c', '🚗'), me: dot('#2f6fd8', '●') };
async function addr(lat, lng) {
  try { const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`); return (await r.json()).display_name || `${lat.toFixed(4)}, ${lng.toFixed(4)}`; }
  catch { return `${lat.toFixed(4)}, ${lng.toFixed(4)}`; }
}
let chatId = null;
function lockChat(box, msg) { chatId = null; box.innerHTML = '<h3>Chat</h3><p class="mute">' + msg + '</p>'; }
function openChat(box, sock, rideId) {
  if (chatId === rideId && box.querySelector('input')) { sock.emit('ride:join', rideId); return; }
  chatId = rideId;
  box.innerHTML = '<h3>Chat</h3><div class="msgs"></div><div class="row"><input type="text" placeholder="Type a message" autocomplete="off"><button type="button" class="btn">Send</button></div>';
  const list = box.querySelector('.msgs'), inp = box.querySelector('input');
  const add = m => { const d = document.createElement('div'); d.className = 'msg' + (m.from === S.user.id ? ' me' : ''); d.textContent = (m.from === S.user.id ? 'You' : m.name) + ': ' + m.text; list.append(d); list.scrollTop = list.scrollHeight; };
  sock.emit('ride:join', rideId);
  api('/rides/' + rideId + '/messages').then(a => a.forEach(add));
  sock.off('chat:msg'); sock.on('chat:msg', m => m.rideId === rideId && add(m));
  const send = () => {
    const text = inp.value.trim(); if (!text) return;
    sock.emit('chat:send', { rideId, text }, res => { if (res && res.error) toast(res.error); });
    inp.value = ''; inp.focus();
  };
  box.querySelector('button').onclick = send;
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
}
function closeChat(box) { chatId = null; box.innerHTML = ''; }
