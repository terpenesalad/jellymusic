// Playlist + cover tests against the mock Jellyfin. Run with a fresh mock.
const { launch, jf, JF } = require('./h');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const state = () => jf('/__state');

(async () => {
  const { browser, page } = await launch();
  const toast = () => page.evaluate(() => document.getElementById('toast').textContent);
  const answer = async (label) => {
    await page.waitForSelector('#modal-ask.open', { timeout: 8000 });
    const title = await page.textContent('#ask-title');
    await page.click(`#modal-ask.open button:text-is("${label}")`);
    return title;
  };
  const anyTrack = (name) => page.evaluate(async (name) => {
    const r = await api(`/Users/${S.uid}/Items`, { IncludeItemTypes: 'Audio', Recursive: true, SearchTerm: name });
    return r.Items[0];
  }, name);
  const addViaSheet = async (trackName, plName) => {
    const t = await anyTrack(trackName);
    await page.evaluate((t) => showTrackSheet(t), t);
    await page.click('.sheet-action:has-text("Add to playlist")');
    await page.click(`.sheet-pl-row:has(.sheet-pl-name:text-is("${plName}"))`, { timeout: 8000 });
    return t;
  };
  let st0 = await state();
  const idOf = (k) => st0[k].Id;

  console.log('1. Add to a playlist you own');
  let t = await addViaSheet('Quiet Song 1', 'My Mix');
  await page.waitForTimeout(700);
  let st = await state();
  ok(st.mine.children.includes(t.Id), 'song is on the server');
  ok((await toast()).includes('Added to "My Mix"'), 'toast says added: ' + await toast());

  console.log('2. Add the same song again');
  await addViaSheet('Quiet Song 1', 'My Mix');
  await page.waitForTimeout(700);
  st = await state();
  ok(st.mine.children.filter((c) => c === t.Id).length === 1, 'no duplicate on server');
  ok((await toast()).includes('Already in'), 'toast says already there: ' + await toast());

  console.log('3. Shared-with-edit playlist');
  t = await addViaSheet('Paper Song 1', 'Collab');
  await page.waitForTimeout(700);
  st = await state();
  ok(st.collab.children.includes(t.Id), 'added to Collab');

  console.log('4. Locked (pre-upgrade) playlist — cancel first');
  await addViaSheet('Late Song 1', 'Old Favourites');
  const title = await answer('Not now');
  ok(/Can't add songs to/.test(title), 'explains: ' + title);
  st = await state();
  ok(st.migrated && !st.migrated.deleted && st.migrated.children.length === 3, 'nothing changed after cancel');

  console.log('5. Locked playlist — Make it mine');
  t = await addViaSheet('Late Song 1', 'Old Favourites');
  await page.waitForSelector('#modal-ask.open', { timeout: 8000 });
  const hasAlt = await page.isVisible('#modal-ask.open button:text-is("Copy it, keep the original")');
  ok(hasAlt, 'multi-account server offers to keep the original');
  await answer('Make it mine');
  await page.waitForTimeout(2500);
  st = await state();
  const mine = st.allPlaylists.filter((p) => p.Name === 'Old Favourites');
  ok(mine.length === 1 && mine[0].owner === st.mine.owner, 'exactly one "Old Favourites", owned by you');
  ok(mine[0] && JSON.stringify(mine[0].children) === JSON.stringify([...st0.migrated.children, t.Id]), 'same songs in same order + new song');
  ok(mine[0] && mine[0].Overview === 'From before the upgrade', 'description carried over');
  ok(mine[0] && mine[0].image && !mine[0].image.path.includes('/metadata/'), 'custom cover carried over: ' + (mine[0]?.image?.path));
  ok(st.migrated.deleted, 'locked original removed');
  ok((await toast()).includes('is yours now'), 'toast: ' + await toast());
  const newOldFavId = mine[0]?.Id;

  console.log('6. The adopted playlist now takes edits normally');
  t = await addViaSheet('Northern Song 2', 'Old Favourites');
  await page.waitForTimeout(700);
  st = await state();
  ok(st.allPlaylists.find((p) => p.Id === newOldFavId)?.children.includes(t.Id), 'added without prompting');

  console.log('7. .m3u playlist — editable copy, file untouched');
  t = await addViaSheet('Quiet Song 2', 'Road Trip');
  await answer('Make editable copy');
  await page.waitForTimeout(2500);
  st = await state();
  const rt = st.allPlaylists.filter((p) => p.Name === 'Road Trip');
  ok(rt.length === 2, 'original file playlist kept + your copy');
  ok(st.disk.some((p) => p.endsWith('Road Trip.m3u')) || st.m3u && !st.m3u.deleted, 'm3u not deleted');
  ok(rt.some((p) => p.owner === st.mine.owner && p.children.includes(t.Id)), 'copy has the new song');

  console.log('8. Another user\'s public playlist — keep the original');
  t = await addViaSheet('Paper Song 2', 'Shared by Other');
  await answer('Copy it, keep the original');
  await page.waitForTimeout(2500);
  st = await state();
  const so = st.allPlaylists.filter((p) => p.Name === 'Shared by Other');
  ok(so.length === 2 && !st.other.deleted, 'their playlist kept, yours added');

  console.log('9. Playlist view: Add songs search, recommendations, header');
  await page.evaluate(async (id) => { await openAlbum(S.cache.playlists.find((p) => p.Id === id)); }, idOf('mine'));
  await page.waitForTimeout(1200);
  const meta0 = await page.textContent('#album-meta');
  ok(/^Playlist by .+ · \d+ songs · \d+ min$/.test(meta0), 'header: ' + meta0);
  await page.evaluate(() => openAddSongsSearch(S.cache.playlists.find((p) => p.Id === S._currentPlaylistId)));
  await page.fill('#addsongs-input', 'Late Song 3');
  await page.evaluate(() => onAddSongsSearch('Late Song 3'));
  await page.waitForSelector('#addsongs-results .rec-add-btn', { timeout: 5000 });
  await page.click('#addsongs-results .rec-add-btn');
  await page.waitForTimeout(800);
  ok((await page.textContent('#addsongs-results .rec-add-btn')) === 'Added', 'button shows Added');
  await page.evaluate(() => closeAddSongs());
  const rows1 = await page.$$eval('#playlist-tracks-container .track-row', (r) => r.length);
  st = await state();
  ok(rows1 === st.mine.children.length, `rows on screen (${rows1}) match server (${st.mine.children.length})`);
  ok(await page.$$eval('#playlist-tracks-container .track-row', (r) => r.every((x) => x.querySelector('.pl-drag-handle'))), 'every row has a drag handle, including new ones');
  const meta1 = await page.textContent('#album-meta');
  ok(meta1.startsWith('Playlist by ') && meta1.includes(`${rows1} songs`), 'header kept its format: ' + meta1);
  const recBtn = await page.$('.recs-section .rec-add-btn');
  if (recBtn) {
    const recId = await page.$eval('.recs-section .rec-row', (r) => r.dataset.trackId);
    await recBtn.click(); await page.waitForTimeout(900);
    st = await state();
    ok(st.mine.children.includes(recId), 'recommendation added on server');
  } else ok(false, 'recommendations rendered');

  console.log('10. Remove from playlist');
  const remId = (await state()).mine.children[0];
  await page.evaluate(async (id) => { const t = S._currentPlaylistTracks.find((x) => x.Id === id); showTrackSheet(t); }, remId);
  await page.click('.sheet-action:has-text("Remove from playlist")');
  await page.waitForTimeout(900);
  st = await state();
  ok(!st.mine.children.includes(remId), 'removed on server');
  ok(!(await page.$(`#tr-${remId}`)), 'row removed on screen');

  console.log('11. Reorder');
  const order0 = (await state()).mine.children;
  await page.evaluate(async () => { await reorderPlaylistTrack(S._currentPlaylistId, 0, 2, document.getElementById('playlist-tracks-container')); });
  await page.waitForTimeout(500);
  st = await state();
  ok(st.mine.children[2] === order0[0], 'server order changed');
  const domOrder = await page.$$eval('#playlist-tracks-container .track-row', (r) => r.map((x) => x.id.slice(3)));
  ok(JSON.stringify(domOrder) === JSON.stringify(st.mine.children), 'screen order matches server');

  console.log('12. "Remove from playlist" is not offered elsewhere');
  await page.evaluate(() => gotoTab('home'));
  const someTrack = await anyTrack('Quiet Song 3');
  await page.evaluate((t) => showTrackSheet(t), someTrack);
  ok(!(await page.isVisible('.sheet-action:has-text("Remove from playlist")')), 'not shown on home');
  await page.evaluate(() => closeSheet());

  console.log('13. Rename, description and cover for a playlist');
  await page.evaluate(async (id) => { await openAlbum(S.cache.playlists.find((p) => p.Id === id)); }, idOf('mine'));
  await page.waitForTimeout(1000);
  const tagBefore = await page.evaluate((id) => _imgTags[id], idOf('mine'));
  await page.evaluate(async () => { await showEditPlaylist(S.cache.playlists.find((p) => p.Id === S._currentPlaylistId)); });
  await page.fill('#pl-name-input', 'My Mix 2');
  await page.fill('#pl-desc-input', 'Fresh description');
  await page.setInputFiles('#pl-cover-input', require('path').join(__dirname, 'fixtures', 'red.jpg'));
  await page.waitForTimeout(300);
  await page.click('#pl-save-btn');
  await page.waitForTimeout(2500);
  st = await state();
  ok(st.mine.Name === 'My Mix 2', 'renamed on server');
  ok(st.mine.Overview === 'Fresh description', 'description saved');
  ok(st.mine.image && st.mine.image.path.includes('/data/playlists/'), 'cover stored with the playlist: ' + st.mine.image?.path);
  const tagAfter = await page.evaluate((id) => _imgTags[id], idOf('mine'));
  ok(tagAfter && tagAfter !== tagBefore, 'app knows the new image tag');
  const heroSrc = await page.$eval('.detail-art-float', (e) => e.src);
  ok(heroSrc.includes('tag=' + tagAfter), 'cover on screen uses the new tag');
  ok((await page.textContent('.detail-name')) === 'My Mix 2', 'title on screen updated');
  // Adding songs (which refreshes the playlist) must not replace the cover with a collage
  await addViaSheet('Northern Song 3', 'My Mix 2');
  await page.waitForTimeout(700);
  await jf('/__scan');
  st = await state();
  ok(st.mine.image.path.includes('/data/playlists/'), 'cover survives adds and scans');

  console.log('14. Album cover with a folder image — make it stick');
  const nl = st.albums.find((a) => a.Name === 'Northern Lights');
  await page.evaluate(async (id) => { openMetaEditor(await api(`/Users/${S.uid}/Items/${id}`)); }, nl.Id);
  await page.setInputFiles('#meta-cover-input', require('path').join(__dirname, 'fixtures', 'blue.jpg'));
  await page.waitForTimeout(300);
  await page.click('#meta-save-btn');
  const t14 = await answer('Turn on & save');
  ok(/stick/.test(t14), 'asked: ' + t14);
  await page.waitForTimeout(2000);
  st = await state();
  let nl2 = st.albums.find((a) => a.Id === nl.Id);
  ok(st.library.LibraryOptions.SaveLocalMetadata === true, 'library now saves artwork into folders');
  ok(nl2.image.path.startsWith('/music/') && nl2.image.path.endsWith('folder.jpg'), 'cover written into album folder: ' + nl2.image.path);
  ok(!st.disk.includes(nl.local), 'old cover.jpg replaced');
  await jf('/__scan');
  st = await state(); nl2 = st.albums.find((a) => a.Id === nl.Id);
  ok(nl2.image.path.endsWith('folder.jpg'), 'still the new cover after a library scan');
  ok((await toast()).includes('Saved'), 'toast: ' + await toast());

  console.log('15. Album cover without a folder image');
  await jf('/__set', { method: 'POST', body: JSON.stringify({ SaveLocalMetadata: false }) });
  const qr = st.albums.find((a) => a.Name === 'Quiet Rooms');
  await page.evaluate(async (id) => { openMetaEditor(await api(`/Users/${S.uid}/Items/${id}`)); }, qr.Id);
  await page.setInputFiles('#meta-cover-input', require('path').join(__dirname, 'fixtures', 'green.jpg'));
  await page.waitForTimeout(300);
  await page.click('#meta-save-btn');
  await page.waitForTimeout(2000);
  ok(!(await page.isVisible('#modal-ask.open')), 'no prompt needed');
  await jf('/__scan');
  st = await state();
  ok(st.albums.find((a) => a.Id === qr.Id).tag !== qr.tag, 'cover changed and survives scan');

  console.log('16. Album cover — "just this once" warns, then reverts on scan as Jellyfin does');
  const pb = st.albums.find((a) => a.Name === 'Paper Boats');
  await page.evaluate(async (id) => { openMetaEditor(await api(`/Users/${S.uid}/Items/${id}`)); }, pb.Id);
  await page.setInputFiles('#meta-cover-input', require('path').join(__dirname, 'fixtures', 'purple.jpg'));
  await page.waitForTimeout(300);
  await page.click('#meta-save-btn');
  await answer('Just this once (may revert)');
  await page.waitForTimeout(1500);
  st = await state();
  ok(st.albums.find((a) => a.Id === pb.Id).tag !== pb.tag, 'cover changed for now');

  console.log('17. Album cover from a track\'s editor, on the album page; on-screen refresh');
  await page.evaluate(async (id) => { await openAlbum(await api(`/Users/${S.uid}/Items/${id}`)); }, qr.Id);
  await page.waitForTimeout(800);
  const qrt = await anyTrack('Quiet Song 4');
  await page.evaluate((t) => openMetaEditor(t), qrt);
  await page.setInputFiles('#meta-cover-input', require('path').join(__dirname, 'fixtures', 'red.jpg'));
  await page.waitForTimeout(300);
  await page.click('#meta-save-btn');
  await page.waitForTimeout(2000);
  const newTag = (await state()).albums.find((a) => a.Id === qr.Id).tag;
  const srcs = await page.$$eval('img', (els) => els.map((e) => e.src));
  const stale = srcs.filter((s) => s.includes(`/Items/${'QR'}`));
  ok(srcs.filter((s) => s.includes(qr.Id)).every((s) => s.includes('tag=' + newTag)), 'every on-screen image of that album uses the new tag');

  console.log('18. A server hiccup (500) during add is retried');
  await jf('/__set', { method: 'POST', body: JSON.stringify({ fail: { path: '^/Playlists/\\w+/Items$', n: 1, code: 503 } }) });
  t = await addViaSheet('Late Song 2', 'My Mix 2');
  await page.waitForTimeout(2000);
  st = await state();
  ok(st.mine.children.includes(t.Id), 'added despite one 503');

  console.log('19. No JS errors');
  ok(page.errors.length === 0, 'page errors: ' + JSON.stringify(page.errors));

  await browser.close();

  console.log('20. Non-admin account');
  const b2 = await launch({ user: 'kid' });
  const p2 = b2.page;
  const r20 = await p2.evaluate(async () => {
    const al = (await api(`/Users/${S.uid}/Items`, { IncludeItemTypes: 'MusicAlbum', Recursive: true })).Items.find((a) => a.Name === 'Late Trains');
    const blob = await (await fetch('/icon-192.png')).blob();
    return await setItemCover(al.Id, new File([blob], 'x.png', { type: 'image/png' }), { label: 'Album cover' });
  });
  ok(!r20.ok && /admin/.test(r20.msg), 'clear message: ' + r20.msg);
  await b2.browser.close();

  console.log(`\n${pass} passed, ${fail} failed`);
  const unk = await jf('/__unknown'); if (unk.length) console.log('unimplemented endpoints hit:', unk);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
