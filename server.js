const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const multer = require('multer');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e7 });

const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || '';
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOAD_DIR));

// ---------- Room state ----------
// rooms[roomId] = {
//   salt, hash, hostToken,
//   current: { type: 'youtube'|'upload'|null, videoId, audioUrl, title, thumbnail },
//   isPlaying, position, lastUpdate,
//   queue: [{ id, type, videoId, audioUrl, title, thumbnail, addedBy }],
//   users: { socketId: { name, isHost } },
//   skipVotes: Set(socketId)
// }
const rooms = {};

function makeRoomId() {
  return crypto.randomBytes(3).toString('hex');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, hash) {
  const attempt = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(attempt), Buffer.from(hash));
}

function currentPosition(room) {
  if (!room.isPlaying) return room.position;
  const elapsed = (Date.now() - room.lastUpdate) / 1000;
  return room.position + elapsed;
}

function publicState(room) {
  return {
    current: room.current,
    isPlaying: room.isPlaying,
    position: currentPosition(room),
    queue: room.queue,
    skipVotes: room.skipVotes.size,
    skipNeeded: Math.max(1, Math.ceil(Object.keys(room.users).length / 2))
  };
}

// ---------- Room creation ----------
app.post('/api/create-room', (req, res) => {
  const { password } = req.body;
  if (!password || password.length < 3) {
    return res.status(400).json({ error: 'Password must be at least 3 characters' });
  }
  const id = makeRoomId();
  const { salt, hash } = hashPassword(password);
  const hostToken = crypto.randomBytes(12).toString('hex');
  rooms[id] = {
    salt, hash, hostToken,
    current: { type: null, videoId: null, audioUrl: null, title: null, thumbnail: null },
    isPlaying: false,
    position: 0,
    lastUpdate: Date.now(),
    queue: [],
    users: {},
    skipVotes: new Set()
  };
  res.json({ roomId: id, hostToken });
});

// ---------- YouTube search ----------
app.get('/api/youtube-search', async (req, res) => {
  const q = req.query.q;
  if (!q) return res.status(400).json({ error: 'Missing query' });
  if (!YOUTUBE_API_KEY) return res.status(500).json({ error: 'Server missing YOUTUBE_API_KEY' });
  try {
    const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=8&q=${encodeURIComponent(q)}&key=${YOUTUBE_API_KEY}`;
    const r = await fetch(url);
    const data = await r.json();
    if (data.error) return res.status(500).json({ error: data.error.message });
    const results = (data.items || []).map(item => ({
      videoId: item.id.videoId,
      title: item.snippet.title,
      channel: item.snippet.channelTitle,
      thumbnail: item.snippet.thumbnails?.default?.url || ''
    }));
    res.json({ results });
  } catch (e) {
    res.status(500).json({ error: 'Search failed' });
  }
});

// ---------- Spotify title lookup (reference only, no playback) ----------
app.get('/api/spotify-info', async (req, res) => {
  const link = req.query.url;
  if (!link) return res.status(400).json({ error: 'Missing url' });
  try {
    const r = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(link)}`);
    if (!r.ok) return res.status(500).json({ error: 'Could not read that Spotify link' });
    const data = await r.json();
    res.json({ title: data.title, thumbnail: data.thumbnail_url });
  } catch (e) {
    res.status(500).json({ error: 'Lookup failed' });
  }
});

// ---------- File upload (own songs) ----------
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const roomId = req.body.roomId || 'misc';
    const dir = path.join(UPLOAD_DIR, roomId);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safe = crypto.randomBytes(6).toString('hex') + path.extname(file.originalname);
    cb(null, safe);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('audio/')) cb(null, true);
    else cb(new Error('Only audio files are allowed'));
  }
});

app.post('/api/upload', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const roomId = req.body.roomId || 'misc';
  const url = `/uploads/${roomId}/${req.file.filename}`;
  res.json({ url, title: req.file.originalname.replace(/\.[^/.]+$/, '') });
});

app.use((err, req, res, next) => {
  if (err) return res.status(400).json({ error: err.message });
  next();
});

// ---------- Sockets ----------
io.on('connection', (socket) => {
  let currentRoomId = null;
  let userName = null;

  socket.on('ping-time', (clientSentAt, cb) => {
    cb({ serverTime: Date.now(), clientSentAt });
  });

  socket.on('join-room', ({ roomId, password, name, hostToken }, cb) => {
    const room = rooms[roomId];
    if (!room) return cb({ success: false, message: 'Room not found' });
    if (!verifyPassword(password || '', room.salt, room.hash)) {
      return cb({ success: false, message: 'Wrong password' });
    }
    const isHost = hostToken && hostToken === room.hostToken;
    currentRoomId = roomId;
    userName = name || 'Anonymous';
    socket.join(roomId);
    room.users[socket.id] = { name: userName, isHost: !!isHost };

    cb({ success: true, isHost: !!isHost, state: publicState(room) });

    io.to(roomId).emit('user-list', Object.values(room.users));
    socket.to(roomId).emit('chat-message', { type: 'system', text: `${userName} joined the room`, ts: Date.now() });
  });

  socket.on('add-to-queue', ({ roomId, type, videoId, audioUrl, title, thumbnail }) => {
    const room = rooms[roomId];
    if (!room) return;
    const name = room.users[socket.id]?.name || 'Someone';
    const item = { id: crypto.randomBytes(3).toString('hex'), type, videoId, audioUrl, title, thumbnail, addedBy: name };

    if (!room.current.type) {
      room.current = { type, videoId, audioUrl, title, thumbnail };
      room.isPlaying = true;
      room.position = 0;
      room.lastUpdate = Date.now();
    } else {
      room.queue.push(item);
    }
    io.to(roomId).emit('sync-state', publicState(room));
    io.to(roomId).emit('chat-message', { type: 'system', text: `${name} added "${title}"`, ts: Date.now() });
  });

  socket.on('play-pause', ({ roomId, isPlaying, position }) => {
    const room = rooms[roomId];
    if (!room) return;
    room.isPlaying = isPlaying;
    room.position = position;
    room.lastUpdate = Date.now();
    socket.to(roomId).emit('sync-state', publicState(room));
  });

  socket.on('seek', ({ roomId, position }) => {
    const room = rooms[roomId];
    if (!room) return;
    room.position = position;
    room.lastUpdate = Date.now();
    socket.to(roomId).emit('sync-state', publicState(room));
  });

  function advanceQueue(room) {
    if (room.queue.length === 0) {
      room.current = { type: null, videoId: null, audioUrl: null, title: null, thumbnail: null };
      room.isPlaying = false;
      room.position = 0;
      return;
    }
    const next = room.queue.shift();
    room.current = { type: next.type, videoId: next.videoId, audioUrl: next.audioUrl, title: next.title, thumbnail: next.thumbnail };
    room.isPlaying = true;
    room.position = 0;
    room.lastUpdate = Date.now();
  }

  socket.on('play-next', ({ roomId }) => {
    const room = rooms[roomId];
    if (!room) return;
    advanceQueue(room);
    room.skipVotes.clear();
    io.to(roomId).emit('sync-state', publicState(room));
  });

  socket.on('play-from-queue', ({ roomId, queueItemId }) => {
    const room = rooms[roomId];
    if (!room) return;
    const idx = room.queue.findIndex(q => q.id === queueItemId);
    if (idx === -1) return;
    const [chosen] = room.queue.splice(idx, 1);
    room.current = { type: chosen.type, videoId: chosen.videoId, audioUrl: chosen.audioUrl, title: chosen.title, thumbnail: chosen.thumbnail };
    room.isPlaying = true;
    room.position = 0;
    room.lastUpdate = Date.now();
    room.skipVotes.clear();
    io.to(roomId).emit('sync-state', publicState(room));
  });

  socket.on('vote-skip', ({ roomId }) => {
    const room = rooms[roomId];
    if (!room) return;
    room.skipVotes.add(socket.id);
    const needed = Math.max(1, Math.ceil(Object.keys(room.users).length / 2));
    if (room.skipVotes.size >= needed) {
      advanceQueue(room);
      room.skipVotes.clear();
      io.to(roomId).emit('chat-message', { type: 'system', text: 'Skipped by vote', ts: Date.now() });
    }
    io.to(roomId).emit('sync-state', publicState(room));
  });

  socket.on('chat-message', ({ roomId, message }) => {
    const room = rooms[roomId];
    if (!room || !message || !message.trim()) return;
    const name = room.users[socket.id]?.name || 'Someone';
    io.to(roomId).emit('chat-message', { type: 'user', name, text: message.trim().slice(0, 500), ts: Date.now() });
  });

  socket.on('resync-request', ({ roomId }) => {
    const room = rooms[roomId];
    if (!room) return;
    socket.emit('sync-state', publicState(room));
  });

  socket.on('disconnect', () => {
    if (currentRoomId && rooms[currentRoomId]) {
      const room = rooms[currentRoomId];
      delete room.users[socket.id];
      room.skipVotes.delete(socket.id);
      io.to(currentRoomId).emit('user-list', Object.values(room.users));
      if (userName) {
        io.to(currentRoomId).emit('chat-message', { type: 'system', text: `${userName} left the room`, ts: Date.now() });
      }
      if (Object.keys(room.users).length === 0) {
        setTimeout(() => {
          if (rooms[currentRoomId] && Object.keys(rooms[currentRoomId].users).length === 0) {
            delete rooms[currentRoomId];
          }
        }, 60000);
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`SyncJam running on port ${PORT}`);
});
