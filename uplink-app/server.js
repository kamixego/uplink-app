const express = require('express');
const http = require('http');
const https = require('https');
const path = require('path');
const { WebSocketServer } = require('ws');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

// Cached YouTube playlist & video metadata endpoints so guitar frets auto-sync with playlist updates
const playlistCache = new Map();
const videoMetaCache = new Map();
const PLAYLIST_CACHE_TTL_MS = 60 * 1000;

function fetchUrlText(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cookie': 'SOCS=CAI; CONSENT=YES+'
      }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchUrlText(res.headers.location).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.setTimeout(8000, () => { req.destroy(new Error('Timeout')); });
  });
}

function cleanArtistName(raw) {
  return (raw || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/VEVO$/i, '')
    .replace(/EminemMusic/i, 'Eminem')
    .trim();
}

function extractBalancedJsonObject(text, startIdx) {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\' && inString) { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(startIdx, i + 1);
    }
  }
  return null;
}

function extractTracksFromYouTubeHtml(html) {
  const marker = html.match(/ytInitialData\s*=\s*\{/);
  if (!marker) return [];
  const braceStart = html.indexOf('{', marker.index);
  const rawJson = extractBalancedJsonObject(html, braceStart);
  if (!rawJson) return [];
  const data = JSON.parse(rawJson);
  const tracks = [];
  const seen = new Set();

  function walk(obj) {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (const item of obj) walk(item);
      return;
    }
    if (obj.lockupViewModel) {
      const lv = obj.lockupViewModel;
      const videoId = lv.contentId || '';
      const meta = lv.metadata && lv.metadata.lockupMetadataViewModel;
      const title = meta && meta.title && meta.title.content ? meta.title.content.trim() : '';
      const rows = meta && meta.metadata && meta.metadata.contentMetadataViewModel && meta.metadata.contentMetadataViewModel.metadataRows;
      let artist = '';
      if (Array.isArray(rows) && rows[0] && Array.isArray(rows[0].metadataParts) && rows[0].metadataParts[0]) {
        artist = cleanArtistName(rows[0].metadataParts[0].text && rows[0].metadataParts[0].text.content);
      }
      if (title && (!videoId || !seen.has(videoId))) {
        if (videoId) seen.add(videoId);
        tracks.push({ videoId, title, artist });
      }
      return;
    }
    if (obj.playlistVideoRenderer) {
      const v = obj.playlistVideoRenderer;
      const videoId = v.videoId || '';
      const title = (v.title && Array.isArray(v.title.runs) ? v.title.runs.map(r => r.text).join('') : '').trim();
      const artist = cleanArtistName(
        v.shortBylineText && Array.isArray(v.shortBylineText.runs)
          ? v.shortBylineText.runs.map(r => r.text).join('')
          : ''
      );
      if (title && (!videoId || !seen.has(videoId))) {
        if (videoId) seen.add(videoId);
        tracks.push({ videoId, title, artist });
      }
      return;
    }
    for (const val of Object.values(obj)) walk(val);
  }

  walk(data);
  return tracks;
}

app.get('/api/oembed-batch', async (req, res) => {
  const rawIds = String(req.query.ids || '').split(',').map(s => s.trim()).filter(s => /^[a-zA-Z0-9_-]{6,20}$/.test(s));
  const ids = [...new Set(rawIds)].slice(0, 45);
  if (ids.length === 0) return res.json({ videos: {} });

  const videos = {};
  const toFetch = [];
  for (const id of ids) {
    if (videoMetaCache.has(id)) videos[id] = videoMetaCache.get(id);
    else toFetch.push(id);
  }

  await Promise.allSettled(toFetch.map(async (id) => {
    try {
      const jsonText = await fetchUrlText(`https://www.youtube.com/oembed?url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}&format=json`);
      const info = JSON.parse(jsonText);
      if (info && info.title) {
        const cleanTitle = String(info.title)
          .replace(/\s*\((?:Official|Audio|Video|Lyrics|Visualizer|Music Video|HD)[^)]*\)|\s*\[(?:Official|Audio|Video|Lyrics|Visualizer|HD)[^\]]*\]/gi, '')
          .trim();
        const entry = {
          videoId: id,
          title: cleanTitle || info.title,
          artist: cleanArtistName(info.author_name || '')
        };
        videoMetaCache.set(id, entry);
        videos[id] = entry;
      }
    } catch (e) {}
  }));

  res.json({ videos });
});

app.get('/api/playlist', async (req, res) => {
  const listId = String(req.query.list || 'PLZ23ggtD0XnY').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!listId) return res.status(400).json({ error: 'Invalid playlist id' });

  const cached = playlistCache.get(listId);
  if (cached && Date.now() - cached.ts < PLAYLIST_CACHE_TTL_MS) {
    return res.json({ listId, tracks: cached.tracks, cached: true });
  }

  try {
    const html = await fetchUrlText(`https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`);
    const tracks = extractTracksFromYouTubeHtml(html);
    // Reject incomplete/consent-gated datacenter scrapes so clients keep full baseline frets
    if (tracks.length >= 5) {
      tracks.forEach(t => { if (t.videoId) videoMetaCache.set(t.videoId, t); });
      playlistCache.set(listId, { ts: Date.now(), tracks });
      return res.json({ listId, tracks, cached: false });
    }
    if (cached) return res.json({ listId, tracks: cached.tracks, cached: true });
    return res.status(502).json({ error: 'Incomplete playlist scrape', count: tracks.length });
  } catch (err) {
    if (cached) return res.json({ listId, tracks: cached.tracks, cached: true });
    return res.status(502).json({ error: err.message });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

// roomCode -> Set of connected sockets in that room
const rooms = new Map();

// Room cleanup timers to allow brief reconnections without destroying the room immediately
const roomCleanupTimers = new Map();

// 25-second ping-pong heartbeat to prevent Render & reverse proxy 55s idle WebSocket termination
const heartbeatInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      console.log('[uplink-server] Terminating dead socket in room:', ws.room);
      return ws.terminate();
    }
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const room = url.searchParams.get('room');
  if (!room) {
    ws.close();
    return;
  }

  ws.isAlive = true;
  ws.room = room;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  // If there was a pending room destruction timer, cancel it
  if (roomCleanupTimers.has(room)) {
    clearTimeout(roomCleanupTimers.get(room));
    roomCleanupTimers.delete(room);
  }

  if (!rooms.has(room)) rooms.set(room, new Set());
  rooms.get(room).add(ws);
  console.log(`[uplink-server] Client joined room ${room} (total: ${rooms.get(room).size})`);

  // Relay messages to the other person(s) in the same room
  ws.on('message', (data) => {
    ws.isAlive = true;
    const str = data.toString();

    // Application-level ping/pong
    try {
      const parsed = JSON.parse(str);
      if (parsed && parsed.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
    } catch (e) {
      // not JSON or other payload
    }

    const peers = rooms.get(ws.room);
    if (!peers) return;
    for (const client of peers) {
      if (client !== ws && client.readyState === 1) {
        client.send(str);
      }
    }
  });

  ws.on('close', () => {
    const peers = rooms.get(ws.room);
    if (peers) {
      peers.delete(ws);
      console.log(`[uplink-server] Client left room ${ws.room} (remaining: ${peers.size})`);
      if (peers.size === 0) {
        // Keep room alive for 45 seconds to give users a chance to reconnect on Wi-Fi/tab switch
        const timer = setTimeout(() => {
          rooms.delete(ws.room);
          roomCleanupTimers.delete(ws.room);
          console.log(`[uplink-server] Room ${ws.room} cleaned up after grace period`);
        }, 45000);
        roomCleanupTimers.set(ws.room, timer);
      }
    }
  });

  ws.on('error', (err) => {
    console.warn(`[uplink-server] Socket error in room ${ws.room}:`, err.message);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('Uplink signaling server running on port ' + PORT);
});
