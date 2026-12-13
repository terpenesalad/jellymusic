// A stand-in Jellyfin server for testing Music Archive.
// Its rules for playlists and images follow Jellyfin 10.10/10.11's source:
//  - Only a playlist's owner (or a user shared with CanEdit) may add, remove,
//    move or rename (PlaylistsController). Others get 403.
//  - Playlists migrated by FixPlaylistOwner have an empty owner + OpenAccess.
//  - Image upload is admin-only, base64 body, content type must be an image.
//  - Playlists always save artwork into their own folder; other items only when
//    the library's SaveLocalMetadata is on (ImageSaver).
//  - On a scan, an image file in the album's folder wins over one in the
//    internal metadata folder (LocalImageProvider order 0).
//  - Each playlist refresh regenerates the collage if the current image lives
//    in the internal metadata folder (BaseDynamicImageProvider).
//  - Image GET: with ?tag= → max-age 1 year, otherwise just "public".
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = +process.env.PORT || 8096;
const MEDIA = path.join(__dirname, 'media');
const log = [];            // every request, for assertions
const unknown = new Set(); // endpoints we didn't implement

/* ---------- tiny PNG encoder (solid colour) ---------- */
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function png(r, g, b, size = 64) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const row = Buffer.alloc(1 + size * 3);
  for (let x = 0; x < size; x++) { row[1 + x * 3] = r; row[2 + x * 3] = g; row[3 + x * 3] = b; }
  const raw = Buffer.concat(Array(size).fill(row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/* ---------- state ---------- */
const nid = () => crypto.randomBytes(16).toString('hex');
const DATA = '/jf/data', META = '/jf/metadata/library', MUSIC = '/music';
const disk = new Map(); // fake filesystem: path -> {data, type, mtime}
let clock = Date.parse('2026-01-01T00:00:00Z');
const tick = () => (clock += 1000);
const writeFile = (p, data, type) => disk.set(p, { data, type, mtime: tick() });

const users = {
  u1: { Id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa01', Name: 'tester', pw: 'pw', admin: true },
  u2: { Id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa02', Name: 'other', pw: 'pw', admin: false },
  u3: { Id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa03', Name: 'kid', pw: 'pw', admin: false },
};
const tokens = new Map(); // token -> user
const library = { Id: nid(), Name: 'Music', Locations: [MUSIC], LibraryOptions: { SaveLocalMetadata: false, EnableRealtimeMonitor: true, MetadataSavers: [], TypeOptions: [] } };
const items = new Map();
const add = (it) => { items.set(it.Id, it); return it; };

function setImage(item, p) {
  const f = disk.get(p);
  item.image = { path: p, mtime: f.mtime };
}
const imageTag = (item) => item.image ? crypto.createHash('md5').update(item.image.path + item.image.mtime).digest('hex') : null;

const artistNames = ['Aurora Lane', 'The Hollow Pines', 'Kito Maru'];
const artists = artistNames.map((n, i) => add({ Id: nid(), Type: 'MusicArtist', Name: n, IsFolder: true, Path: `${MUSIC}/${n}` }));
artists.forEach((a, i) => { const p = `${META}/${a.Id.slice(0,2)}/${a.Id}/folder.png`; writeFile(p, png(40 + i * 60, 80, 160), 'image/png'); setImage(a, p); });

const albums = [];
const tracks = [];
let tnum = 0;
const albumDefs = [
  { name: 'Northern Lights', artist: 0, year: 2019, n: 4, folderImage: true },
  { name: 'Quiet Rooms', artist: 1, year: 2021, n: 4, folderImage: false },
  { name: 'Paper Boats', artist: 2, year: 2023, n: 3, folderImage: true },
  { name: 'Late Trains', artist: 0, year: 2024, n: 3, folderImage: false },
];
albumDefs.forEach((d, ai) => {
  const ar = artists[d.artist];
  const folder = `${MUSIC}/${ar.Name}/${d.name}`;
  const al = add({ Id: nid(), Type: 'MusicAlbum', Name: d.name, IsFolder: true, Path: folder, AlbumArtist: ar.Name, ArtistId: ar.Id, ProductionYear: d.year, Genres: [['Indie', 'Ambient', 'Electronic', 'Indie'][ai]], DateCreated: new Date(Date.parse('2026-11-20') + ai * 86400000).toISOString(), LockedFields: [] });
  if (d.folderImage) { const p = `${folder}/cover.jpg`; writeFile(p, png(200, 60 + ai * 40, 40), 'image/png'); setImage(al, p); al.localFolderImage = p; }
  else { const p = `${META}/${al.Id.slice(0,2)}/${al.Id}/poster.png`; writeFile(p, png(60, 160, 60 + ai * 30), 'image/png'); setImage(al, p); }
  albums.push(al);
  for (let i = 0; i < d.n; i++) {
    tnum++;
    const t = add({ Id: nid(), Type: 'Audio', MediaType: 'Audio', Name: `${d.name.split(' ')[0]} Song ${i + 1}`, IndexNumber: i + 1, ParentIndexNumber: 1, AlbumId: al.Id, Album: al.Name, AlbumArtist: ar.Name, Artists: [ar.Name], ArtistId: ar.Id, ProductionYear: d.year, Genres: al.Genres, RunTimeTicks: 7 * 1e7, file: path.join(MEDIA, `t${tnum}.mp3`), Path: `${folder}/${i + 1}.mp3`, DateCreated: al.DateCreated, LockedFields: [] });
    tracks.push(t);
  }
});

// Playlists. Path inside DATA = Jellyfin-managed; .m3u = file in the library.
const pl = (name, owner, opts = {}) => {
  const p = add({ Id: nid(), Type: 'Playlist', MediaType: 'Audio', Name: name, IsFolder: true, Path: opts.path || `${DATA}/playlists/${name}`, OwnerUserId: owner, OpenAccess: !!opts.open, Shares: opts.shares || [], children: opts.children || [], Overview: opts.overview || '', LockedFields: [] });
  regenerateCollage(p);
  return p;
};
function regenerateCollage(p) {
  const kids = p.children.map((id) => items.get(id)).filter(Boolean);
  if (!kids.length && !p.image) return;
  // Only if no image, or the current one lives in internal metadata.
  if (p.image && !p.image.path.startsWith(META)) return;
  const old = p.image?.path;
  const h = crypto.createHash('md5').update(p.children.join()).digest();
  const np = `${META}/${p.Id.slice(0,2)}/${p.Id}/collage-${tick()}.png`;
  writeFile(np, png(h[0], h[1], h[2]), 'image/png');
  setImage(p, np);
  if (old && old !== np) disk.delete(old);
}
const U1 = users.u1.Id, U2 = users.u2.Id;
const playlists = {
  mine: pl('My Mix', U1, { children: [tracks[0].Id, tracks[5].Id] }),
  migrated: pl('Old Favourites', '', { open: true, children: [tracks[1].Id, tracks[6].Id, tracks[9].Id], overview: 'From before the upgrade' }),
  other: pl('Shared by Other', U2, { open: true, children: [tracks[2].Id] }),
  m3u: pl('Road Trip', '', { path: `${MUSIC}/Playlists/Road Trip.m3u`, children: [tracks[3].Id, tracks[7].Id] }),
  collab: pl('Collab', U2, { shares: [{ UserId: U1, CanEdit: true }], children: [tracks[4].Id] }),
  privateOther: pl('Hidden Other', U2, { children: [tracks[8].Id] }),
};
// Give the migrated playlist a custom (uploaded) cover in its own folder.
{ const p = `${DATA}/playlists/Old Favourites/folder.jpg`; writeFile(p, png(250, 200, 20), 'image/png'); setImage(playlists.migrated, p); }

const isShared = (p) => p.Path.startsWith(DATA);
function plVisible(p, uid) {
  if (!isShared(p)) return true;
  if (p.OpenAccess || p.OwnerUserId === uid) return true;
  return p.Shares.some((s) => s.UserId === uid);
}
const canEdit = (p, uid) => p.OwnerUserId === uid || p.Shares.some((s) => s.CanEdit && s.UserId === uid);

/* ---------- DTOs ---------- */
function dto(it, uid) {
  const o = { Id: it.Id, Name: it.Name, Type: it.Type, ServerId: 'srv1', IsFolder: !!it.IsFolder, SortName: it.Name.toLowerCase(), Path: it.Path, Overview: it.Overview || undefined, LockedFields: it.LockedFields || [], LockData: !!it.LockData };
  const tag = imageTag(it);
  o.ImageTags = tag ? { Primary: tag } : {};
  o.BackdropImageTags = [];
  for (const k of ['MediaType', 'IndexNumber', 'ParentIndexNumber', 'AlbumId', 'Album', 'AlbumArtist', 'Artists', 'ProductionYear', 'Genres', 'RunTimeTicks', 'DateCreated', 'PremiereDate']) if (it[k] !== undefined) o[k] = it[k];
  if (it.Type === 'Audio') {
    const al = items.get(it.AlbumId);
    const at = al && imageTag(al);
    if (at) o.AlbumPrimaryImageTag = at;
    o.ArtistItems = (it.Artists || []).map((n) => ({ Name: n, Id: artists.find((a) => a.Name === n)?.Id }));
    o.AlbumArtists = [{ Name: it.AlbumArtist, Id: artists.find((a) => a.Name === it.AlbumArtist)?.Id }];
    o.ParentId = it.AlbumId;
    o.MediaSources = [{ Id: it.Id, Container: 'mp3', Bitrate: 96000 }];
  }
  if (it.Type === 'MusicAlbum') {
    o.AlbumArtists = [{ Name: it.AlbumArtist, Id: it.ArtistId }];
    o.Artists = [it.AlbumArtist];
    o.ChildCount = tracks.filter((t) => t.AlbumId === it.Id).length;
  }
  if (it.Type === 'Playlist') o.ChildCount = it.children.length;
  o.UserData = { IsFavorite: !!(it.fav && it.fav[uid]), PlayCount: (it.plays && it.plays[uid]) || 0, Played: false, Key: it.Id };
  return o;
}

/* ---------- helpers ---------- */
function send(res, code, body, headers = {}) {
  const h = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,DELETE,PUT,OPTIONS', ...headers };
  if (body === undefined || body === null) { res.writeHead(code, h); return res.end(); }
  if (Buffer.isBuffer(body)) { res.writeHead(code, h); return res.end(body); }
  if (typeof body === 'string') { res.writeHead(code, { 'Content-Type': 'text/plain', ...h }); return res.end(body); }
  res.writeHead(code, { 'Content-Type': 'application/json', ...h });
  res.end(JSON.stringify(body));
}
function authUser(req, url) {
  const tok = req.headers['x-emby-token'] || url.searchParams.get('api_key') || url.searchParams.get('ApiKey') ||
    ((req.headers['x-emby-authorization'] || req.headers['authorization'] || '').match(/Token="([^"]+)"/) || [])[1];
  return tok && tokens.get(tok);
}
function readBody(req) {
  return new Promise((resolve) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => resolve(Buffer.concat(c))); });
}
const csv = (v) => (v ? v.split(',').filter(Boolean) : []);
const ci = (sp, k) => { for (const [kk, v] of sp) if (kk.toLowerCase() === k.toLowerCase()) return v; return null; };

function queryItems(user, sp) {
  let list = [...items.values()];
  const types = csv(ci(sp, 'IncludeItemTypes'));
  const parent = ci(sp, 'ParentId');
  if (parent) {
    const p = items.get(parent);
    if (!p) return null;
    if (p.Type === 'Playlist') {
      if (!plVisible(p, user.Id)) return null;
      list = p.children.map((id) => items.get(id)).filter(Boolean);
    } else if (p.Type === 'MusicAlbum') list = tracks.filter((t) => t.AlbumId === p.Id);
    else list = list.filter((i) => i.ParentId === parent);
  }
  if (types.length) list = list.filter((i) => types.includes(i.Type));
  list = list.filter((i) => i.Type !== 'Playlist' || plVisible(i, user.Id));
  const ids = csv(ci(sp, 'Ids'));
  if (ids.length) list = ids.map((id) => items.get(id)).filter(Boolean);
  const term = ci(sp, 'SearchTerm');
  if (term) list = list.filter((i) => i.Name.toLowerCase().includes(term.toLowerCase()) || (i.Type === 'Audio' && (i.Artists || []).some((a) => a.toLowerCase().includes(term.toLowerCase()))));
  const artistIds = csv(ci(sp, 'ArtistIds') || ci(sp, 'AlbumArtistIds') || ci(sp, 'ContributingArtistIds'));
  if (artistIds.length) list = list.filter((i) => artistIds.includes(i.ArtistId));
  const genres = csv(ci(sp, 'Genres'));
  if (genres.length) list = list.filter((i) => (i.Genres || []).some((g) => genres.includes(g)));
  const filters = csv(ci(sp, 'Filters'));
  if (filters.includes('IsFavorite') || ci(sp, 'IsFavorite') === 'true') list = list.filter((i) => i.fav && i.fav[user.Id]);
  const sortBy = csv(ci(sp, 'SortBy'));
  if (sortBy[0] === 'Random') list = list.sort(() => Math.random() - 0.5);
  else if (sortBy[0] === 'SortName' || sortBy[0] === 'Name') list = list.sort((a, b) => a.Name.localeCompare(b.Name));
  else if (sortBy[0] === 'DateCreated') list = list.sort((a, b) => (a.DateCreated || '').localeCompare(b.DateCreated || ''));
  else if (sortBy[0] === 'IndexNumber') list = list.sort((a, b) => (a.IndexNumber || 0) - (b.IndexNumber || 0));
  if ((ci(sp, 'SortOrder') || '').startsWith('Desc')) list.reverse();
  const total = list.length;
  const start = +(ci(sp, 'StartIndex') || 0);
  const lim = ci(sp, 'Limit');
  list = list.slice(start, lim ? start + +lim : undefined);
  return { Items: list.map((i) => dto(i, user.Id)), TotalRecordCount: total, StartIndex: start };
}

function scanLibrary() {
  // Local folder images win (LocalImageProvider), then collages refresh.
  for (const al of albums) {
    if (al.localFolderImage && disk.has(al.localFolderImage) && al.image?.path !== al.localFolderImage) setImage(al, al.localFolderImage);
  }
  for (const p of [...items.values()].filter((i) => i.Type === "Playlist")) regenerateCollage(p);
}
function saveImage(item, buf, mime) {
  const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
  const saveLocally = item.Type === 'Playlist' ? true : !!library.LibraryOptions.SaveLocalMetadata;
  const old = item.image?.path;
  let np;
  if (item.Type === 'Playlist') np = isShared(item) ? `${item.Path}/folder.${ext}` : `${item.Path.replace(/\.m3u8?$/, '')}-folder.${ext}`;
  else if (saveLocally && item.Type === 'MusicAlbum') np = `${item.Path}/folder.${ext}`;
  else np = `${META}/${item.Id.slice(0,2)}/${item.Id}/poster.${ext}`;
  writeFile(np, buf, mime);
  setImage(item, np);
  if (item.Type === 'MusicAlbum' && np.startsWith(item.Path)) item.localFolderImage = np;
  if (old && old !== np && (saveLocally || old.startsWith(META))) {
    disk.delete(old);
    if (item.localFolderImage === old) item.localFolderImage = np.startsWith(item.Path) ? np : null;
  }
}

/* ---------- server ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const sp = url.searchParams;
  const m = req.method;
  const entry = { m, p, q: url.search, t: Date.now() };
  log.push(entry);
  if (m === 'OPTIONS') return send(res, 204);
  if (p.startsWith('/__')) {
    // Test hooks
    if (p === '/__log') return send(res, 200, log.slice(+(sp.get('from') || 0)));
    if (p === '/__unknown') return send(res, 200, [...unknown]);
    if (p === '/__scan') { scanLibrary(); return send(res, 200, { ok: true }); }
    if (p === '/__state') {
      const out = {};
      for (const [k, v] of Object.entries(playlists)) { const cur = items.get(v.Id); out[k] = v.deleted ? { Id: v.Id, deleted: true } : cur ? { Id: v.Id, Name: cur.Name, children: cur.children, image: cur.image, owner: cur.OwnerUserId, Overview: cur.Overview } : null; }
      out.allPlaylists = [...items.values()].filter((i) => i.Type === 'Playlist').map((i) => ({ Id: i.Id, Name: i.Name, owner: i.OwnerUserId, children: i.children, image: i.image, Overview: i.Overview, Path: i.Path }));
      out.albums = albums.map((a) => ({ Id: a.Id, Name: a.Name, image: a.image, local: a.localFolderImage, tag: imageTag(a) }));
      out.library = library;
      out.disk = [...disk.keys()];
      return send(res, 200, out);
    }
    if (p === '/__set') { const b = JSON.parse((await readBody(req)).toString() || '{}'); if (b.SaveLocalMetadata !== undefined) library.LibraryOptions.SaveLocalMetadata = b.SaveLocalMetadata; if (b.musicReadOnly !== undefined) server.musicReadOnly = b.musicReadOnly; if (b.fail) server.fail = b.fail; return send(res, 200, { ok: true }); }
    return send(res, 404);
  }

  try {
    if (p === '/System/Info/Public') return send(res, 200, { ServerName: 'MockJF', Version: '10.11.11', Id: 'srv1', LocalAddress: `http://localhost:${PORT}`, StartupWizardCompleted: true });
    if (p === '/System/Ping') return send(res, 200, 'Jellyfin Server');
    if (p === '/Users/AuthenticateByName' && m === 'POST') {
      const b = JSON.parse((await readBody(req)).toString() || '{}');
      const u = Object.values(users).find((x) => x.Name.toLowerCase() === (b.Username || '').toLowerCase() && x.pw === b.Pw);
      if (!u) return send(res, 401, 'Error processing request.');
      const tok = nid(); tokens.set(tok, u);
      return send(res, 200, { User: { Id: u.Id, Name: u.Name, Policy: { IsAdministrator: u.admin } }, AccessToken: tok, ServerId: 'srv1' });
    }
    const user = authUser(req, url);
    if (!user) return send(res, 401, 'Unauthorized');
    if (server.fail && new RegExp(server.fail.path).test(p) && server.fail.n > 0) { server.fail.n--; return send(res, server.fail.code || 500); }

    let mm;
    // Users
    if ((mm = p.match(/^\/Users\/(\w+)$/)) && m === 'GET') { const u = Object.values(users).find((x) => x.Id === mm[1]); return u ? send(res, 200, { Id: u.Id, Name: u.Name, Policy: { IsAdministrator: u.admin } }) : send(res, 404); }
    if (p === '/Users' && m === 'GET') { if (!user.admin) return send(res, 403); return send(res, 200, Object.values(users).map((u) => ({ Id: u.Id, Name: u.Name, Policy: { IsAdministrator: u.admin } }))); }
    if (p === '/Users/Me') return send(res, 200, { Id: user.Id, Name: user.Name, Policy: { IsAdministrator: user.admin } });
    if ((mm = p.match(/^\/Users\/(\w+)\/Items$/)) && m === 'GET') {
      if (mm[1] !== user.Id && !user.admin) return send(res, 403);
      const r = queryItems(user, sp); return r ? send(res, 200, r) : send(res, 404);
    }
    if ((mm = p.match(/^\/Users\/(\w+)\/Items\/Latest$/))) return send(res, 200, queryItems(user, sp).Items);
    if ((mm = p.match(/^\/(?:Users\/\w+\/)?Items\/(\w+)$/)) && m === 'GET') {
      const it = items.get(mm[1]);
      if (!it || (it.Type === 'Playlist' && !plVisible(it, user.Id))) return send(res, 404);
      return send(res, 200, dto(it, user.Id));
    }
    if ((mm = p.match(/^\/(?:Users\/\w+\/FavoriteItems|UserFavoriteItems)\/(\w+)$/))) {
      const it = items.get(mm[1]); if (!it) return send(res, 404);
      it.fav = it.fav || {}; it.fav[user.Id] = m === 'POST';
      return send(res, 200, dto(it, user.Id).UserData);
    }
    if ((mm = p.match(/^\/(?:Users\/\w+\/PlayedItems|UserPlayedItems)\/(\w+)$/))) { const it = items.get(mm[1]); if (!it) return send(res, 404); return send(res, 200, dto(it, user.Id).UserData); }

    // Item update (admin only — RequiresElevation)
    if ((mm = p.match(/^\/Items\/(\w+)$/)) && m === 'POST') {
      if (!user.admin) return send(res, 403);
      const it = items.get(mm[1]); if (!it) return send(res, 404);
      const b = JSON.parse((await readBody(req)).toString() || '{}');
      for (const k of ['Name', 'Overview', 'ProductionYear', 'PremiereDate', 'AlbumArtist', 'Artists', 'Album', 'Genres', 'IndexNumber', 'ParentIndexNumber', 'LockedFields', 'LockData']) if (b[k] !== undefined) it[k] = b[k];
      // Jellyfin keeps the playlist's own fields (owner/shares/children) on item update
      return send(res, 204);
    }
    if ((mm = p.match(/^\/Items\/(\w+)$/)) && m === 'DELETE') {
      const it = items.get(mm[1]); if (!it) return send(res, 404);
      const can = user.admin || (it.Type === 'Playlist' && it.OwnerUserId === user.Id);
      if (!can) return send(res, 401, 'Unauthorized access');
      items.delete(it.Id);
      for (const [k, v] of Object.entries(playlists)) if (v.Id === it.Id) playlists[k] = { Id: it.Id, deleted: true };
      if (it.Path && it.Path.endsWith('.m3u')) disk.delete(it.Path);
      return send(res, 204);
    }

    // Images
    if ((mm = p.match(/^\/Items\/(\w+)\/Images$/)) && m === 'GET') {
      const it = items.get(mm[1]); if (!it) return send(res, 404);
      return send(res, 200, it.image ? [{ ImageType: 'Primary', ImageIndex: null, ImageTag: imageTag(it), Path: it.image.path, Width: 64, Height: 64 }] : []);
    }
    if ((mm = p.match(/^\/Items\/(\w+)\/Images\/(\w+)(?:\/\d+)?$/))) {
      const it = items.get(mm[1]); if (!it) return send(res, 404);
      if (m === 'GET' || m === 'HEAD') {
        if (mm[2] !== 'Primary' || !it.image || !disk.has(it.image.path)) return send(res, 404);
        const f = disk.get(it.image.path);
        const h = { 'Content-Type': f.type, 'Last-Modified': new Date(f.mtime).toUTCString(), 'Cache-Control': sp.get('tag') ? 'public, max-age=31536000' : 'public' };
        return send(res, 200, f.data, h);
      }
      if (m === 'POST') {
        if (!user.admin) return send(res, 403);
        const ct = (req.headers['content-type'] || '').split(';')[0];
        if (!/^image\/(jpeg|jpg|png|webp|gif|bmp|svg\+xml|tiff)$/.test(ct)) return send(res, 400, 'Incorrect ContentType.');
        const body = (await readBody(req)).toString();
        const buf = Buffer.from(body, 'base64');
        if (!buf.length) return send(res, 400, 'empty');
        if (server.musicReadOnly && it.Type === 'MusicAlbum' && library.LibraryOptions.SaveLocalMetadata) {
          // ImageSaver falls back to the internal metadata path when the media folder isn't writable
          const keep = library.LibraryOptions.SaveLocalMetadata; library.LibraryOptions.SaveLocalMetadata = false;
          saveImage(it, buf, ct); library.LibraryOptions.SaveLocalMetadata = keep;
        } else saveImage(it, buf, ct);
        return send(res, 204);
      }
      if (m === 'DELETE') { if (!user.admin) return send(res, 403); if (it.image) disk.delete(it.image.path); it.image = null; return send(res, 204); }
    }

    // Library
    if (p === '/Library/VirtualFolders' && m === 'GET') { if (!user.admin) return send(res, 403); return send(res, 200, [{ Name: library.Name, Locations: library.Locations, CollectionType: 'music', ItemId: library.Id, LibraryOptions: library.LibraryOptions }]); }
    if (p === '/Library/VirtualFolders/LibraryOptions' && m === 'POST') {
      if (!user.admin) return send(res, 403);
      const b = JSON.parse((await readBody(req)).toString() || '{}');
      if (b.Id !== library.Id) return send(res, 404);
      library.LibraryOptions = b.LibraryOptions; return send(res, 204);
    }
    if (p === '/Library/Refresh' && m === 'POST') { if (!user.admin) return send(res, 403); scanLibrary(); return send(res, 204); }
    if ((mm = p.match(/^\/Items\/(\w+)\/Refresh$/)) && m === 'POST') { if (!user.admin) return send(res, 403); scanLibrary(); return send(res, 204); }

    // Playlists
    if (p === '/Playlists' && m === 'POST') {
      const b = JSON.parse((await readBody(req)).toString() || '{}');
      const owner = b.UserId || user.Id;
      if (owner !== user.Id && !user.admin) return send(res, 403);
      const ids = [...new Set((b.Ids || csv(sp.get('Ids'))).filter((id) => items.get(id)?.Type === 'Audio'))];
      const np = pl(b.Name || sp.get('Name') || 'New Playlist', owner, { children: ids, open: !!b.IsPublic });
      return send(res, 200, { Id: np.Id });
    }
    if ((mm = p.match(/^\/Playlists\/(\w+)$/))) {
      const it = items.get(mm[1]);
      if (!it || it.Type !== 'Playlist' || !plVisible(it, user.Id)) return send(res, 404, 'Playlist not found');
      if (m === 'GET') return send(res, 200, { OpenAccess: it.OpenAccess, Shares: it.Shares, ItemIds: it.children });
      if (m === 'POST') {
        if (!canEdit(it, user.Id)) return send(res, 403);
        const b = JSON.parse((await readBody(req)).toString() || '{}');
        if (b.Name) it.Name = b.Name;
        if (b.Ids) it.children = [...new Set(b.Ids)];
        if (b.IsPublic !== undefined) it.OpenAccess = b.IsPublic;
        return send(res, 204);
      }
    }
    if ((mm = p.match(/^\/Playlists\/(\w+)\/Users$/))) {
      const it = items.get(mm[1]); if (!it || !plVisible(it, user.Id)) return send(res, 404);
      return it.OwnerUserId === user.Id ? send(res, 200, it.Shares) : send(res, 403);
    }
    if ((mm = p.match(/^\/Playlists\/(\w+)\/Users\/(\w+)$/)) && m === 'GET') {
      const it = items.get(mm[1]); if (!it || !plVisible(it, user.Id)) return send(res, 404);
      const ok = it.Shares.some((s) => s.CanEdit && s.UserId === user.Id) || mm[2] === user.Id;
      if (!ok) return send(res, 403);
      const s = it.Shares.find((x) => x.UserId === mm[2]);
      return s ? send(res, 200, s) : send(res, 404);
    }
    if ((mm = p.match(/^\/Playlists\/(\w+)\/Items$/))) {
      const it = items.get(mm[1]);
      if (!it || it.Type !== 'Playlist' || !plVisible(it, user.Id)) return send(res, 404, 'Playlist not found');
      if (m === 'GET') {
        const kids = it.children.map((id) => items.get(id)).filter(Boolean).map((c) => ({ ...dto(c, user.Id), PlaylistItemId: c.Id }));
        return send(res, 200, { Items: kids, TotalRecordCount: kids.length, StartIndex: 0 });
      }
      if (!canEdit(it, user.Id)) return send(res, 403);
      if (m === 'POST') {
        const ids = csv(sp.get('Ids') || sp.get('ids')).filter((id) => items.get(id)?.Type === 'Audio' && !it.children.includes(id));
        it.children.push(...new Set(ids));
        regenerateCollage(it); // QueueRefresh -> dynamic image provider
        return send(res, 204);
      }
      if (m === 'DELETE') {
        const ids = csv(sp.get('EntryIds'));
        it.children = it.children.filter((c) => !ids.includes(c));
        regenerateCollage(it);
        return send(res, 204);
      }
    }
    if ((mm = p.match(/^\/Playlists\/(\w+)\/Items\/(\w+)\/Move\/(\d+)$/)) && m === 'POST') {
      const it = items.get(mm[1]); if (!it || !plVisible(it, user.Id)) return send(res, 404);
      if (!canEdit(it, user.Id)) return send(res, 403);
      const i = it.children.indexOf(mm[2]); if (i < 0) return send(res, 404);
      it.children.splice(i, 1); it.children.splice(+mm[3], 0, mm[2]);
      return send(res, 204);
    }

    // Audio
    if ((mm = p.match(/^\/Audio\/(\w+)\/(stream|universal)(\.\w+)?$/))) {
      const it = items.get(mm[1]); if (!it || !it.file) return send(res, 404);
      const data = fs.readFileSync(it.file);
      const range = req.headers.range;
      const h = { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes' };
      if (range) {
        const [s, e] = range.replace('bytes=', '').split('-');
        const start = +s, end = e ? +e : data.length - 1;
        return send(res, 206, data.subarray(start, end + 1), { ...h, 'Content-Range': `bytes ${start}-${end}/${data.length}`, 'Content-Length': end - start + 1 });
      }
      return send(res, 200, data, { ...h, 'Content-Length': data.length });
    }
    if ((mm = p.match(/^\/Audio\/(\w+)\/Lyrics$/))) return send(res, 404);
    if ((mm = p.match(/^\/(Items|Artists|Albums|Songs)\/(\w+)\/(InstantMix|Similar)$/))) {
      const lim = +(sp.get('Limit') || 20);
      return send(res, 200, { Items: tracks.slice().sort(() => Math.random() - 0.5).slice(0, lim).map((t) => dto(t, user.Id)), TotalRecordCount: lim });
    }
    if (p === '/MusicGenres' || p === '/Genres') { const g = [...new Set(albums.flatMap((a) => a.Genres))]; return send(res, 200, { Items: g.map((n) => ({ Id: crypto.createHash('md5').update(n).digest('hex'), Name: n, Type: 'MusicGenre', ImageTags: {} })), TotalRecordCount: g.length }); }
    if (p === '/Artists' || p === '/Artists/AlbumArtists') return send(res, 200, { Items: artists.map((a) => dto(a, user.Id)), TotalRecordCount: artists.length });
    if (p.startsWith('/Sessions')) {
      if (p === '/Sessions' && m === 'GET') return send(res, 200, []);
      return send(res, 204);
    }
    if (p === '/Items/Counts') return send(res, 200, { SongCount: tracks.length, AlbumCount: albums.length, ArtistCount: artists.length });
    unknown.add(`${m} ${p.replace(/[0-9a-f]{32}/g, ':id')}`);
    return send(res, 404);
  } catch (e) {
    console.error(e);
    return send(res, 500, String(e));
  }
});
server.listen(PORT, () => console.log('mock jellyfin on', PORT));
module.exports = { server };
