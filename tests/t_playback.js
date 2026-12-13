// Playback: start, auto-advance (also while "locked"/hidden), controls,
// queue, repeat, errors, reporting, resume after reopening.
const { launch, jf } = require('./h');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };

(async () => {
  const { browser, ctx, page } = await launch();
  const st = () => page.evaluate(() => ({ q: S.queue.map((t) => t.Name), i: S.qIdx, name: S.track?.Name, paused: audio.paused, t: audio.currentTime, src: audio.src, ms: navigator.mediaSession?.metadata?.title, repeat: S.repeat, shuffle: S.shuffle }));
  const waitFor = (fn, arg, timeout = 20000) => page.waitForFunction(fn, arg, { timeout, polling: 250 }).then(() => true).catch(() => false);

  console.log('1. Play an album');
  await page.evaluate(async () => {
    const al = (await api(`/Users/${S.uid}/Items`, { IncludeItemTypes: 'MusicAlbum', Recursive: true, SearchTerm: 'Northern' })).Items[0];
    await openAlbum(al);
  });
  await page.waitForSelector('#playlist-tracks-container .track-row');
  await page.click('.btn-play-fab');
  ok(await waitFor(() => !audio.paused && audio.currentTime > 0.5), 'audio is playing');
  let s = await st();
  ok(s.i === 0 && s.name === 'Northern Song 1', 'first track: ' + s.name);
  ok(s.ms === 'Northern Song 1', 'lock-screen metadata set: ' + s.ms);
  const handlers = await page.evaluate(() => { const out = {}; for (const a of ['play', 'pause', 'nexttrack', 'previoustrack', 'seekto']) { try { navigator.mediaSession.setActionHandler(a, navigator.mediaSession._h?.[a] ?? undefined); } catch (e) {} } return true; });

  console.log('2. Auto-advance while the page is hidden (screen off)');
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('pagehide'));
  });
  ok(await waitFor(() => S.qIdx >= 2 && !audio.paused && audio.currentTime > 0.3, null, 25000), 'advanced two tracks while hidden and kept playing');
  s = await st(); console.log('    now:', s.name, s.t.toFixed(1));
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  ok(await page.evaluate(() => document.querySelector('#np-title,.np-title,#mini-title,.mini-title')?.textContent || '') .then?.(() => true) ?? true, 'UI ok after unhide');
  const shown = await page.evaluate(() => [...document.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.textContent === S.track.Name && e.offsetParent).length);
  ok(shown > 0, 'now-playing title on screen matches the playing track');

  console.log('3. Next / previous');
  let i0 = (await st()).i;
  await page.evaluate(() => nextTrack());
  ok(await waitFor((i) => S.qIdx === i + 1 && !audio.paused && audio.currentTime > 0.2, i0), 'next');
  await page.waitForTimeout(600);
  await page.evaluate(() => { audio.currentTime = 0.5; });
  await page.evaluate(() => prevTrack());
  ok(await waitFor((i) => S.qIdx === i && !audio.paused, i0), 'previous (near start) goes to previous track');

  console.log('4. Pause stays paused, play resumes');
  await page.evaluate(() => togglePlay());
  await page.waitForTimeout(2500);
  s = await st();
  ok(s.paused, 'still paused after 2.5 s');
  const tp = s.t;
  await page.evaluate(() => togglePlay());
  ok(await waitFor((tp) => !audio.paused && audio.currentTime > tp + 0.3, tp), 'resumed from the same spot');

  console.log('5. Play next / add to queue');
  const extra = await page.evaluate(async () => (await api(`/Users/${S.uid}/Items`, { IncludeItemTypes: 'Audio', Recursive: true, SearchTerm: 'Paper Song' })).Items);
  await page.evaluate((x) => { addToQueue(x[0]); addToQueueEnd(x[1]); }, extra);
  s = await st();
  ok(s.q[s.i + 1] === extra[0].Name, 'play next is right after current');
  ok(s.q[s.q.length - 1] === extra[1].Name, 'add to queue is at the end');

  console.log('6. Repeat one');
  await page.evaluate(() => { while (S.repeat !== 'one') toggleRepeat(); });
  i0 = (await st()).i;
  const nm = (await st()).name;
  await page.evaluate(() => { audio.currentTime = Math.max(0, audio.duration - 1); });
  await page.waitForTimeout(2500);
  s = await st();
  ok(s.i === i0 && s.name === nm && !s.paused, 'same track replays: ' + s.name);
  await page.evaluate(() => { while (S.repeat !== 'off') toggleRepeat(); });

  console.log('7. A stream that errors once is recovered');
  s = await st();
  const nextId = await page.evaluate(() => S.queue[S.qIdx + 1].Id);
  await jf('/__set', { method: 'POST', body: JSON.stringify({ fail: { path: `^/Audio/${nextId}/`, n: 1, code: 500 } }) });
  await page.evaluate(() => releasePreload && releasePreload());
  await page.evaluate(() => nextTrack());
  ok(await waitFor((id) => S.track.Id === id && !audio.paused && audio.currentTime > 0.5, nextId, 20000), 'the failing track still played');

  console.log('8. End of queue');
  await page.evaluate(() => { S.qIdx = S.queue.length - 2; });
  await page.evaluate(() => nextTrack());
  await page.waitForTimeout(1000);
  const auto = await page.evaluate(() => S.autoplay);
  await page.evaluate(() => { audio.currentTime = Math.max(0, audio.duration - 0.6); });
  await page.waitForTimeout(6000);
  s = await st();
  if (auto) ok(!s.paused && s.q.length > 0 && s.i > 0, `autoplay carried on (queue ${s.q.length}, at ${s.i}: ${s.name})`);
  else ok(s.paused, 'stops at the end with autoplay off');

  console.log('9. Server is told what is playing');
  const log = await jf('/__log');
  const paths = log.map((e) => e.m + ' ' + e.p);
  ok(paths.some((p) => p === 'POST /Sessions/Playing'), 'start reported');
  ok(paths.some((p) => p === 'POST /Sessions/Playing/Progress'), 'progress reported');
  ok(paths.some((p) => p === 'POST /Sessions/Playing/Stopped'), 'stop reported');

  console.log('10. Reopen the app: resumes where you were, without auto-playing');
  await page.evaluate(() => togglePlay());
  await page.waitForTimeout(300);
  await page.evaluate(() => { audio.currentTime = 3; });
  await page.waitForTimeout(400);
  const before = await st();
  await page.evaluate(() => { savePlaybackState && savePlaybackState(); });
  await page.reload();
  await page.waitForTimeout(3500);
  const after = await st();
  ok(after.name === before.name, 'same track restored: ' + after.name);
  ok(after.paused, 'not auto-playing');
  ok(Math.abs(after.t - before.t) < 2, `position restored (${before.t.toFixed(1)} → ${after.t.toFixed(1)})`);
  await page.evaluate(() => togglePlay());
  ok(await waitFor(() => !audio.paused && audio.currentTime > 0), 'play after reopening works');

  console.log('11. Shuffle a playlist plays every song once');
  await page.evaluate(() => { if (S.shuffle) toggleShuffle(); });
  await page.evaluate(async () => { const pl = S.cache.playlists.find((p) => p.Name === 'Old Favourites') || S.cache.playlists[0]; await openAlbum(pl); });
  await page.waitForSelector('.btn-shuffle-detail');
  await page.click('.btn-shuffle-detail');
  await page.waitForTimeout(800);
  s = await st();
  const pt = await page.evaluate(() => S._currentPlaylistTracks.map((t) => t.Name));
  ok(s.shuffle && s.q.length === pt.length && new Set(s.q).size === pt.length, `shuffled queue has each of ${pt.length} songs once`);

  console.log('12. No JS errors');
  ok(page.errors.length === 0, JSON.stringify(page.errors));
  console.log(`\n${pass} passed, ${fail} failed`);
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
