// Feature sweep: library tabs, search, artist, bangers, lyrics, sleep timer,
// downloads + offline play, new playlist from a song, delete playlist,
// edit track info, backup, connection check, sign out.
const { launch, jf } = require('./h');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };

(async () => {
  const { browser, page } = await launch();
  const waitFor = (fn, arg, timeout = 15000) => page.waitForFunction(fn, arg, { timeout, polling: 250 }).then(() => true).catch(() => false);
  const state = () => jf('/__state');
  const answer = async (label) => { await page.waitForSelector('#modal-ask.open', { timeout: 8000 }); await page.click(`#modal-ask.open button:text-is("${label}")`); };

  console.log('1. Library tabs');
  await page.click('#nb-library');
  for (const [tab, min] of [['playlists', 5], ['albums', 4], ['artists', 3]]) {
    await page.click(`#lib-chip-${tab}`);
    await page.waitForTimeout(600);
    const n = await page.$$eval('#lib-list .album-wall-card, #lib-list .lib-row, #lib-list [class*="row"], #lib-list [class*="card"]', (e) => new Set(e.filter((x) => x.offsetParent).map((x) => x.title || x.innerText.split('\n')[0])).size);
    ok(n >= min, `${tab}: ${n} shown`);
  }
  await page.click('#lib-chip-albums');
  await page.fill('#lib-search-input', 'paper');
  await page.evaluate(() => onLibSearch());
  await page.waitForTimeout(400);
  const filtered = await page.$eval('#lib-list', (e) => [...e.querySelectorAll('[title]')].map((x) => x.title).join('|') + e.innerText);
  ok(filtered.includes('Paper Boats') && !filtered.includes('Quiet Rooms'), 'filter this list works');
  await page.fill('#lib-search-input', ''); await page.evaluate(() => onLibSearch());

  console.log('2. Search');
  await page.click('#nb-search');
  await page.fill('#s-input', 'paper');
  await page.evaluate(() => onSearchInput('paper'));
  ok(await waitFor(() => /Paper Boats/.test(document.getElementById('search-body').innerText) && /Paper Song/.test(document.getElementById('search-body').innerText)), 'finds album and songs');
  await page.fill('#s-input', 'kito');
  await page.evaluate(() => onSearchInput('kito'));
  ok(await waitFor(() => /Kito Maru/.test(document.getElementById('search-body').innerText)), 'finds artist');

  console.log('3. Artist page');
  await page.evaluate(async () => { const a = (await api(`/Users/${S.uid}/Items`, { IncludeItemTypes: 'MusicArtist', Recursive: true, SearchTerm: 'Aurora' })).Items[0]; await openArtist(a); });
  ok(await waitFor(() => /Northern Lights/.test(document.getElementById('view-artist')?.innerText || '') && /Late Trains/.test(document.getElementById('view-artist')?.innerText || '')), 'shows both albums');

  console.log('4. Bangers');
  const tr = await page.evaluate(async () => (await api(`/Users/${S.uid}/Items`, { IncludeItemTypes: 'Audio', Recursive: true, SearchTerm: 'Quiet Song 3' })).Items[0]);
  await page.evaluate((t) => showTrackSheet(t), tr);
  await page.click(`[data-banger-for="${tr.Id}"]`);
  ok(await page.evaluate((id) => isBanger(id), tr.Id), 'marked as banger');
  await page.evaluate(() => closeSheet());
  await page.click('#nb-library'); await page.click('#lib-chip-bangers'); await page.waitForTimeout(600);
  ok((await page.$eval('#lib-list', (e) => e.innerText)).includes('Quiet Song 3'), 'shows in Bangers tab');

  console.log('5. Lyrics with none on the server');
  await page.evaluate((t) => playQueue([t], 0, 'Album', 'x'), tr);
  await waitFor(() => !audio.paused);
  await page.evaluate(() => loadLyrics());
  ok(await waitFor(() => /No lyrics found/.test(document.getElementById('lyrics-inner')?.textContent || '')), 'friendly "no lyrics" message');

  console.log('6. Sleep timer');
  await page.evaluate(() => setSleepTimer(30));
  ok(await page.evaluate(() => !!(localStorage.getItem('ma_sleep'))), 'timer set and saved');
  await page.evaluate(() => cancelSleepTimer());
  ok(await page.evaluate(() => !localStorage.getItem('ma_sleep') || !JSON.parse(localStorage.getItem('ma_sleep')).at), 'timer cancelled');

  console.log('7. Download an album and play it offline');
  await page.evaluate(async () => { const al = (await api(`/Users/${S.uid}/Items`, { IncludeItemTypes: 'MusicAlbum', Recursive: true, SearchTerm: 'Late' })).Items[0]; await openAlbum(al); });
  await page.waitForSelector('[id^="album-dl-btn-"]');
  await page.click('[id^="album-dl-btn-"]');
  ok(await waitFor(() => { const ids = (S._currentPlaylistTracks || []).length ? [] : null; return Object.keys(_offlineIndex).length >= 3; }, null, 30000), 'all 3 songs downloaded');
  const lateIds = await page.evaluate(async () => (await api(`/Users/${S.uid}/Items`, { IncludeItemTypes: 'Audio', Recursive: true, SearchTerm: 'Late Song' })).Items);
  await page.context().setOffline(true);
  await page.evaluate((ts) => playQueue(ts, 0, 'Album', 'Late Trains'), lateIds);
  ok(await waitFor(() => !audio.paused && audio.currentTime > 0.5 && audio.src.startsWith('blob:'), null, 15000), 'plays from the download with no connection');
  await page.context().setOffline(false);
  await page.click('#nb-library'); await page.click('#lib-chip-offline'); await page.waitForTimeout(700);
  const dl = await page.$eval('#lib-list', (e) => e.textContent + [...e.querySelectorAll('[title]')].map((x) => x.title).join('|'));
  ok(/Late Song 1/.test(dl) || /Late Trains/.test(dl), 'Downloads tab lists them: ' + dl.slice(0, 80));

  console.log('8. New playlist straight from a song');
  await page.evaluate((t) => { showTrackSheet(t); }, tr);
  await page.click('.sheet-action:has-text("Add to playlist")');
  await page.click('.sheet-action:has-text("New playlist")');
  await page.fill('#pl-name-input', 'Night Drive');
  await page.fill('#pl-desc-input', 'for later');
  await page.click('#pl-save-btn');
  await page.waitForTimeout(1500);
  let st = await state();
  const nd = st.allPlaylists.find((p) => p.Name === 'Night Drive');
  ok(nd && nd.children.length === 1 && nd.children[0] === tr.Id, 'created with the song in it');
  ok(nd && nd.Overview === 'for later', 'description saved');
  ok(await page.evaluate(() => S.cache.playlists.some((p) => p.Name === 'Night Drive')), 'shows in your playlists');

  console.log('9. Delete a playlist');
  await page.evaluate(async (id) => { await openAlbum(S.cache.playlists.find((p) => p.Id === id)); }, nd.Id);
  await page.click('button[title="Delete playlist"]');
  await answer('Delete');
  await page.waitForTimeout(1000);
  st = await state();
  ok(!st.allPlaylists.some((p) => p.Name === 'Night Drive'), 'deleted on server');

  console.log('10. Edit a song\'s info');
  await page.evaluate((t) => openMetaEditor(t), tr);
  await page.fill('#meta-name', 'Quiet Song Three');
  await page.click('#meta-save-btn');
  await page.waitForTimeout(1200);
  const renamed = await page.evaluate(async (id) => (await api(`/Users/${S.uid}/Items/${id}`)).Name, tr.Id);
  ok(renamed === 'Quiet Song Three', 'renamed on server');

  console.log('11. Backup');
  const bk = await page.evaluate(async () => { const b = await buildBackup(false); return { keys: Object.keys(b || {}), size: JSON.stringify(b).length }; });
  ok(bk.size > 100, `backup built (${bk.size} bytes, keys: ${bk.keys.slice(0, 6).join(',')})`);

  console.log('12. Connection check');
  await page.evaluate(() => openConnectionCheck());
  await page.waitForTimeout(4000);
  const cc = await page.evaluate(() => document.body.innerText);
  ok(!/ReferenceError|TypeError/.test(cc), 'runs without errors');

  console.log('13. Sign out');
  await page.evaluate(() => doLogout());
  await page.waitForTimeout(2000);
  ok(await page.evaluate(() => !localStorage.getItem('ma') && !!document.getElementById('l-url')?.offsetParent), 'back at the sign-in screen');

  console.log('14. No JS errors');
  ok(page.errors.length === 0, JSON.stringify(page.errors));
  console.log(`\n${pass} passed, ${fail} failed`);
  const unk = await jf('/__unknown'); if (unk.length) console.log('unimplemented endpoints hit:', unk);
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
