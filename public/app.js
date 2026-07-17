const socket = io();

// ---------- state ----------
let roomId = null;
let userName = 'Anonymous';
let hostToken = null;
let isHost = false;
let serverTimeOffset = 0;
let applyingRemote = false;
let currentQueue = [];
let currentItem = { type: null };
let ytPlayer = null;
let ytReady = false;
let audioEl = new Audio();
let progressTimer = null;
let audioUnlocked = false;
let lastState = null;

document.getElementById('unlockBanner').onclick = () => {
  audioUnlocked = true;
  document.getElementById('unlockBanner').style.display = 'none';
  if (lastState) applyState(lastState, true);
};

// ---------- clock sync ----------
function syncClock() {
  const sentAt = Date.now();
  socket.emit('ping-time', sentAt, ({ serverTime, clientSentAt }) => {
    const now = Date.now();
    const rtt = now - clientSentAt;
    serverTimeOffset = (serverTime + rtt / 2) - now;
  });
}
setInterval(syncClock, 15000);
syncClock();

// ---------- YouTube ----------
function onYouTubeIframeAPIReady() {
  ytPlayer = new YT.Player('ytHost', {
    height: '1', width: '1',
    playerVars: { rel: 0 },
    events: {
      onReady: () => { ytReady = true; if (roomId) socket.emit('resync-request', { roomId }); },
      onStateChange: onYTStateChange
    }
  });
}
function onYTStateChange(e) {
  if (applyingRemote) return;
  if (currentItem.type !== 'youtube') return;
  if (e.data === YT.PlayerState.ENDED) {
    socket.emit('play-next', { roomId });
  }
}

// ---------- media engine: abstracts YouTube vs uploaded audio ----------
const media = {
  load(item, position, playing) {
    if (item.type === 'youtube') {
      audioEl.pause();
      if (ytReady && ytPlayer.loadVideoById) {
        applyingRemote = true;
        if (playing) ytPlayer.loadVideoById(item.videoId, position);
        else ytPlayer.cueVideoById(item.videoId, position);
        setTimeout(() => { applyingRemote = false; }, 500);
      }
    } else if (item.type === 'upload') {
      if (ytReady && ytPlayer.stopVideo) ytPlayer.stopVideo();
      audioEl.src = item.audioUrl;
      audioEl.currentTime = position;
      if (playing) audioEl.play().catch(() => {});
      else audioEl.pause();
    }
  },
  syncTo(item, position, playing) {
    if (item.type === 'youtube') {
      if (!ytReady || !ytPlayer.getCurrentTime) return;
      const loaded = ytPlayer.getVideoData && ytPlayer.getVideoData().video_id;
      if (loaded !== item.videoId) { this.load(item, position, playing); return; }
      const drift = Math.abs(ytPlayer.getCurrentTime() - position);
      if (drift > 1.5) ytPlayer.seekTo(position, true);
      if (playing) ytPlayer.playVideo(); else ytPlayer.pauseVideo();
    } else if (item.type === 'upload') {
      if (!audioEl.src || !audioEl.src.endsWith(item.audioUrl)) { this.load(item, position, playing); return; }
      const drift = Math.abs(audioEl.currentTime - position);
      if (drift > 1.5) audioEl.currentTime = position;
      if (playing) audioEl.play().catch(() => {}); else audioEl.pause();
    }
  },
  getCurrentTime() {
    if (currentItem.type === 'youtube' && ytReady && ytPlayer.getCurrentTime) return ytPlayer.getCurrentTime();
    if (currentItem.type === 'upload') return audioEl.currentTime;
    return 0;
  },
  getDuration() {
    if (currentItem.type === 'youtube' && ytReady && ytPlayer.getDuration) return ytPlayer.getDuration();
    if (currentItem.type === 'upload') return audioEl.duration || 0;
    return 0;
  },
  play() {
    if (currentItem.type === 'youtube' && ytReady) ytPlayer.playVideo();
    if (currentItem.type === 'upload') audioEl.play().catch(() => {});
  },
  pause() {
    if (currentItem.type === 'youtube' && ytReady) ytPlayer.pauseVideo();
    if (currentItem.type === 'upload') audioEl.pause();
  },
  seek(sec) {
    if (currentItem.type === 'youtube' && ytReady) ytPlayer.seekTo(sec, true);
    if (currentItem.type === 'upload') audioEl.currentTime = sec;
  }
};
audioEl.addEventListener('ended', () => { if (!applyingRemote) socket.emit('play-next', { roomId }); });

// ---------- landing: create/join ----------
document.getElementById('createRoomBtn').onclick = async () => {
  const name = document.getElementById('hostName').value.trim();
  const password = document.getElementById('hostPassword').value;
  const errEl = document.getElementById('createErr');
  errEl.textContent = '';
  if (!name) return errEl.textContent = 'Enter your name';
  if (!password || password.length < 3) return errEl.textContent = 'Password needs at least 3 characters';

  try {
    const res = await fetch('/api/create-room', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    const data = await res.json();
    if (data.error) return errEl.textContent = data.error;
    userName = name;
    hostToken = data.hostToken;
    enterRoom(data.roomId, password, data.hostToken);
  } catch (e) {
    errEl.textContent = 'Could not create room — try again';
  }
};

document.getElementById('joinRoomBtn').onclick = () => {
  const name = document.getElementById('joinName').value.trim();
  const code = document.getElementById('joinCode').value.trim().toLowerCase();
  const password = document.getElementById('joinPassword').value;
  const errEl = document.getElementById('joinErr');
  errEl.textContent = '';
  if (!name) return errEl.textContent = 'Enter your name';
  if (!code) return errEl.textContent = 'Enter the room code';
  if (!password) return errEl.textContent = 'Enter the password';
  userName = name;
  enterRoom(code, password, null);
};

function enterRoom(id, password, token) {
  roomId = id;
  socket.emit('join-room', { roomId, password, name: userName, hostToken: token }, (res) => {
    if (!res.success) {
      const errEl = document.getElementById('joinErr') || document.getElementById('createErr');
      errEl.textContent = res.message;
      return;
    }
    isHost = res.isHost;
    document.getElementById('landing').style.display = 'none';
    document.getElementById('room').style.display = 'block';
    document.getElementById('roomCodeText').textContent = roomId;
    applyState(res.state);
  });
}

document.getElementById('copyInviteBtn').onclick = () => {
  navigator.clipboard.writeText(`Room code: ${roomId}  (ask the host for the password)`);
  showToast('Invite info copied');
};
document.getElementById('leaveBtn').onclick = () => location.reload();

// ---------- tabs ----------
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
  };
});

// ---------- YouTube search ----------
document.getElementById('ytSearchBtn').onclick = doYTSearch;
document.getElementById('ytSearchInput').addEventListener('keydown', e => { if (e.key === 'Enter') doYTSearch(); });

async function doYTSearch() {
  const q = document.getElementById('ytSearchInput').value.trim();
  if (!q) return;
  const resultsEl = document.getElementById('ytResults');
  resultsEl.innerHTML = '<p class="hint">Searching…</p>';
  try {
    const res = await fetch('/api/youtube-search?q=' + encodeURIComponent(q));
    const data = await res.json();
    if (data.error) { resultsEl.innerHTML = `<p class="hint">${escapeHtml(data.error)}</p>`; return; }
    resultsEl.innerHTML = '';
    (data.results || []).forEach(r => {
      const div = document.createElement('div');
      div.className = 'result-item';
      div.innerHTML = `<img src="${r.thumbnail}"><div class="result-info"><div class="result-title">${escapeHtml(r.title)}</div><div class="result-sub">${escapeHtml(r.channel)}</div></div><button class="result-add-btn">+ Add</button>`;
      div.querySelector('.result-add-btn').onclick = () => addToQueue({ type: 'youtube', videoId: r.videoId, title: r.title, thumbnail: r.thumbnail });
      resultsEl.appendChild(div);
    });
    if (!data.results || !data.results.length) resultsEl.innerHTML = '<p class="hint">No results</p>';
  } catch (e) {
    resultsEl.innerHTML = '<p class="hint">Search failed</p>';
  }
}

// ---------- Spotify lookup (reference only) ----------
document.getElementById('spotifyBtn').onclick = async () => {
  const link = document.getElementById('spotifyInput').value.trim();
  const el = document.getElementById('spotifyResult');
  if (!link) return;
  el.innerHTML = '<p class="hint">Looking up…</p>';
  try {
    const res = await fetch('/api/spotify-info?url=' + encodeURIComponent(link));
    const data = await res.json();
    if (data.error) { el.innerHTML = `<p class="hint">${escapeHtml(data.error)}</p>`; return; }
    el.innerHTML = `<div class="result-item"><img src="${data.thumbnail}"><div class="result-info"><div class="result-title">${escapeHtml(data.title)}</div><div class="result-sub">from Spotify — search this on YouTube to add it</div></div><button class="result-add-btn" id="useTitleBtn">Use title</button></div>`;
    document.getElementById('useTitleBtn').onclick = () => {
      document.getElementById('ytSearchInput').value = data.title;
      doYTSearch();
    };
  } catch (e) {
    el.innerHTML = '<p class="hint">Could not read that link</p>';
  }
};

// ---------- uploads ----------
document.getElementById('uploadDrop').onclick = () => document.getElementById('fileInput').click();
document.getElementById('fileInput').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const resultEl = document.getElementById('uploadResult');
  document.getElementById('uploadLabel').textContent = 'Uploading…';
  const form = new FormData();
  form.append('file', file);
  form.append('roomId', roomId);
  try {
    const res = await fetch('/api/upload', { method: 'POST', body: form });
    const data = await res.json();
    document.getElementById('uploadLabel').innerHTML = 'Click to choose an audio file <em>(mp3, m4a, wav — up to 20MB)</em>';
    if (data.error) { resultEl.innerHTML = `<p class="hint">${escapeHtml(data.error)}</p>`; return; }
    resultEl.innerHTML = `<div class="result-item"><div class="result-info"><div class="result-title">${escapeHtml(data.title)}</div><div class="result-sub">uploaded track</div></div><button class="result-add-btn">+ Add</button></div>`;
    resultEl.querySelector('.result-add-btn').onclick = () => addToQueue({ type: 'upload', audioUrl: data.url, title: data.title });
  } catch (e) {
    document.getElementById('uploadLabel').innerHTML = 'Click to choose an audio file <em>(mp3, m4a, wav — up to 20MB)</em>';
    resultEl.innerHTML = '<p class="hint">Upload failed</p>';
  }
};

function addToQueue({ type, videoId, audioUrl, title, thumbnail }) {
  socket.emit('add-to-queue', { roomId, type, videoId, audioUrl, title, thumbnail });
  showToast(`Added "${title}"`);
}

// ---------- playback controls ----------
document.getElementById('playPauseBtn').onclick = () => {
  if (!currentItem.type) return;
  if (!audioUnlocked) { audioUnlocked = true; document.getElementById('unlockBanner').style.display = 'none'; }
  const playing = document.getElementById('playPauseBtn').textContent.includes('▶');
  if (playing) media.play(); else media.pause();
  socket.emit('play-pause', { roomId, isPlaying: playing, position: media.getCurrentTime() });
  document.getElementById('playPauseBtn').textContent = playing ? '⏸' : '▶';
};

document.getElementById('progressTrack').onclick = (e) => {
  if (!currentItem.type) return;
  const rect = e.currentTarget.getBoundingClientRect();
  const pct = (e.clientX - rect.left) / rect.width;
  const dur = media.getDuration();
  if (!dur) return;
  const pos = pct * dur;
  media.seek(pos);
  socket.emit('seek', { roomId, position: pos });
};

document.getElementById('skipBtn').onclick = () => socket.emit('vote-skip', { roomId });

// ---------- chat ----------
document.getElementById('chatSendBtn').onclick = sendChat;
document.getElementById('chatInput').addEventListener('keydown', e => { if (e.key === 'Enter') sendChat(); });
function sendChat() {
  const input = document.getElementById('chatInput');
  const msg = input.value.trim();
  if (!msg) return;
  socket.emit('chat-message', { roomId, message: msg });
  input.value = '';
}

function appendChat({ type, name, text, ts }) {
  const log = document.getElementById('chatLog');
  const div = document.createElement('div');
  div.className = 'chat-msg' + (type === 'system' ? ' system' : '');
  if (type === 'system') div.textContent = text;
  else div.innerHTML = `<span class="name">${escapeHtml(name)}</span>${escapeHtml(text)}`;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

// ---------- socket events ----------
socket.on('sync-state', (state) => applyState(state));
socket.on('chat-message', (msg) => appendChat(msg));
socket.on('user-list', (users) => {
  document.getElementById('userList').innerHTML = users.map(u =>
    `<span class="user-chip${u.isHost ? ' host' : ''}">${escapeHtml(u.name)}${u.isHost ? ' ★' : ''}</span>`
  ).join('');
});

function applyState(state, forceApply) {
  lastState = state;
  currentQueue = state.queue || [];
  renderQueue();

  document.getElementById('skipCount').textContent = `(${state.skipVotes}/${state.skipNeeded})`;

  const item = state.current || { type: null };
  const changedTrack = item.type !== currentItem.type || item.videoId !== currentItem.videoId || item.audioUrl !== currentItem.audioUrl;
  currentItem = item;

  const disc = document.getElementById('roomDisc');
  const art = document.getElementById('discArt');
  const fallback = document.getElementById('discLabelFallback');
  const tonearm = document.getElementById('roomTonearm');
  const vis = document.getElementById('visualizer');
  const banner = document.getElementById('unlockBanner');

  if (!item.type) {
    document.getElementById('npEyebrow').textContent = 'NOTHING PLAYING';
    document.getElementById('npTitle').textContent = 'Search or upload a song to start the jam';
    document.getElementById('npSub').textContent = '';
    disc.classList.remove('spinning');
    tonearm.classList.remove('dropped');
    vis.classList.remove('active');
    art.style.display = 'none';
    fallback.style.display = 'flex';
    document.getElementById('playPauseBtn').textContent = '▶';
    banner.style.display = 'none';
    return;
  }

  document.getElementById('npEyebrow').textContent = item.type === 'youtube' ? 'FROM YOUTUBE' : 'UPLOADED TRACK';
  document.getElementById('npTitle').textContent = item.title || 'Untitled';
  document.getElementById('npSub').textContent = state.isPlaying ? 'Now playing' : 'Paused';

  if (item.thumbnail) { art.src = item.thumbnail; art.style.display = 'block'; fallback.style.display = 'none'; }
  else { art.style.display = 'none'; fallback.style.display = 'flex'; }

  disc.classList.toggle('spinning', state.isPlaying);
  tonearm.classList.toggle('dropped', state.isPlaying);
  vis.classList.toggle('active', state.isPlaying);
  document.getElementById('playPauseBtn').textContent = state.isPlaying ? '⏸' : '▶';

  if (!audioUnlocked && state.isPlaying) {
    banner.style.display = 'block';
    return; // don't touch the player until the person taps the banner
  }
  banner.style.display = 'none';

  if (changedTrack || forceApply) media.load(item, state.position, state.isPlaying);
  else media.syncTo(item, state.position, state.isPlaying);
}

function renderQueue() {
  const el = document.getElementById('queueList');
  document.getElementById('queueCountBadge').textContent = currentQueue.length ? `(${currentQueue.length})` : '';
  if (!currentQueue.length) { el.innerHTML = '<p class="empty-note">Queue\'s empty — add something from Find a song.</p>'; return; }
  el.innerHTML = currentQueue.map(q => `
    <div class="queue-item">
      <span class="queue-badge">${q.type === 'youtube' ? 'YT' : 'FILE'}</span>
      <div class="queue-item-info">
        <div class="queue-item-title">${escapeHtml(q.title)}</div>
        <div class="queue-item-sub">added by ${escapeHtml(q.addedBy)}</div>
      </div>
      <button class="queue-play-btn" data-id="${q.id}">▶ Play</button>
    </div>
  `).join('');
  el.querySelectorAll('.queue-play-btn').forEach(btn => {
    btn.onclick = () => socket.emit('play-from-queue', { roomId, queueItemId: btn.dataset.id });
  });
}

// ---------- progress bar ticking ----------
setInterval(() => {
  if (!currentItem.type) return;
  const dur = media.getDuration();
  const cur = media.getCurrentTime();
  if (dur > 0) {
    document.getElementById('progressFill').style.width = Math.min(100, (cur / dur) * 100) + '%';
    document.getElementById('timeTotal').textContent = formatTime(dur);
  }
  document.getElementById('timeElapsed').textContent = formatTime(cur);
}, 500);

function formatTime(s) {
  if (!isFinite(s) || s < 0) return '0:00';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60).toString().padStart(2, '0');
  return `${m}:${sec}`;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function showToast(msg) {
  const c = document.getElementById('toasts');
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  c.appendChild(t);
  setTimeout(() => t.remove(), 3500);
}

// periodic resync so late-drift gets corrected
setInterval(() => { if (roomId) socket.emit('resync-request', { roomId }); }, 20000);
