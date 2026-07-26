/* ============================================================
   GLOBAL MEDIA PLAYER
   Shared by music.html, dashboard.html, tools.html (any page that
   includes the _player_bar.html partial). Drives the bottom bar:
   laptop (mpv) playback, phone (<audio>) playback, or both — plus
   next/prev, which walks the downloaded-library list when the
   active source is our own player, or defers to playerctl (via
   /controls/media/next|prev) when it's "typical laptop media"
   (Spotify, a browser tab, etc).
   Polls continuously (independent of user action) so every open
   tab/device stays in sync with whatever's actually playing.

   Every track change crossfades (~1.75s overlap) on whichever output(s)
   are active: the laptop side via two mpv "decks" controlled over
   IPC (see music_player.py), the phone side via two <audio> elements
   ramped client-side. FADE_SECONDS must match music_player.py.
   ============================================================ */
(() => {
  'use strict';

  const bar = document.getElementById('music-player');
  if (!bar) return; // page doesn't include the player bar — nothing to do

  const FADE_SECONDS = 1.75;
  const FADE_STEPS = 30;

  // If a track has timestamped lyrics and the first line doesn't start
  // until at least this far in, a crossfade-in skips ahead so it lands
  // closer to the first lyric instead of fading into dead air.
  const LATE_LYRIC_THRESHOLD_SECONDS = 5;
  const LYRIC_LEAD_IN_SECONDS = 2; // land a couple seconds ahead of the first lyric, not right on top of it
  const LYRIC_LEAD_OUT_SECONDS = 2; // start fading out a couple seconds before the last lyric ends, not right on top of it

  window.library = window.library || [];
  let current = null;          // { filename, title, uploader }
  let queue = null;            // playlist playback: { tracks, mode: 'loop'|'shuffle', index }
  let queueAdvancePending = false; // per-track guard so the proactive early-advance only fires once
  let currentEffectiveEnd = null; // seconds; last synced lyric's end time for the current track, or null to use the real file duration
  let outputMode = 'laptop';   // 'laptop' | 'phone' | 'both'
  let statusTimer = null;
  let idleWatcher = null;
  let seeking = false;
  let readOnlyMode = false;
  let queuePanelOpen = false;

  const audio = document.getElementById('phone-audio'); // absent on the mini bar (dashboard) — laptop-only there
  const seekbar = document.getElementById('np-seekbar');

  function fmtTime(sec) {
    if (sec == null || isNaN(sec)) return '0:00';
    sec = Math.max(0, Math.floor(sec));
    const m = Math.floor(sec / 60);
    const s = String(sec % 60).padStart(2, '0');
    return `${m}:${s}`;
  }

  async function postJSON(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    return res.json();
  }

  // --- Library (shared across pages so next/prev can walk it even
  //     on dashboard/tools, which don't render the library list UI) ---

  async function loadLibrary() {
    try {
      const res = await fetch('/media/music/api/library');
      const data = await res.json();
      window.library = data.tracks || [];
    } catch (err) { /* ignore, next/prev just won't have data yet */ }
    if (typeof window.onLibraryLoaded === 'function') window.onLibraryLoaded();
  }
  window.loadLibrary = loadLibrary;

  // --- Lyrics-aware start/end offsets ---
  // Only the start half is consulted when crossfading INTO a track
  // (never on a deliberate fresh play): if the track has synced lyrics
  // and the first line starts late, skip ahead a few seconds so the
  // fade-in lands closer to where the vocals actually begin instead of
  // on a long intro. The end half (below) is consulted for every track,
  // to fade out at the last lyric's timestamp instead of riding out
  // trailing instrumental/silence to the literal end of the file.

  const lyricsDataCache = new Map(); // filename -> Promise<timed_lyrics[] | null>

  function fetchTimedLyrics(filename) {
    if (lyricsDataCache.has(filename)) return lyricsDataCache.get(filename);
    const promise = (async () => {
      try {
        // Hard timeout: a next/play click must never hang waiting on this
        // — if the lyrics lookup doesn't answer promptly, just proceed
        // without an offset instead of stalling playback.
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 1500);
        let res;
        try {
          res = await fetch('/media/music/api/lyrics/' + encodeURIComponent(filename), { signal: controller.signal });
        } finally {
          clearTimeout(timeout);
        }
        if (!res.ok) return null;
        const data = await res.json();
        const lines = data.lyrics && data.lyrics.timed_lyrics;
        if (!data.lyrics || !data.lyrics.synced || !lines || !lines.length) return null;
        return lines;
      } catch (err) {
        return null;
      }
    })();
    lyricsDataCache.set(filename, promise);
    return promise;
  }

  async function computeLyricsStartOffset(filename) {
    const lines = await fetchTimedLyrics(filename);
    if (!lines) return 0;
    const firstMs = lines[0].start_ms;
    if (firstMs == null || firstMs < LATE_LYRIC_THRESHOLD_SECONDS * 1000) return 0;
    return Math.max(0, firstMs / 1000 - LYRIC_LEAD_IN_SECONDS);
  }

  // Returns the effective end-of-track timestamp in seconds (a bit
  // before the last lyric actually ends, so the fade-out lands just
  // ahead of it rather than right on top of it), or null if the track
  // has no usable synced lyrics (meaning: fade out at the real end of
  // the file, same as before).
  async function computeLyricsEndOffset(filename) {
    const lines = await fetchTimedLyrics(filename);
    if (!lines) return null;
    const lastEndMs = lines[lines.length - 1].end_ms;
    if (lastEndMs == null) return null;
    return Math.max(0, lastEndMs / 1000 - LYRIC_LEAD_OUT_SECONDS);
  }

  // --- Universal queue ---
  // Every track that plays — whether from an explicit playlist (mode
  // 'loop'/'shuffle') or a standalone pick (mode 'auto') — lives in
  // `queue`: an ordered `tracks` array plus an `index` into it.
  // Tracks behind `index` are real play history (so Previous replays
  // what you actually just heard); for 'auto' mode, tracks ahead of
  // `index` are a pre-shuffled "up next" buffer kept topped up by
  // ensureAutoQueueFilled() so there's always something real to show
  // in the queue-view panel and to advance into, instead of deciding
  // the next track only at the moment it's needed.

  const AUTO_QUEUE_LOOKAHEAD = 8;   // how many upcoming picks to keep buffered
  const AUTO_QUEUE_AVOID_RECENT = 15; // don't repeat anything picked/played this recently, library size permitting
  const AUTO_QUEUE_HISTORY_KEEP = 15; // trim history further back than this, so the array doesn't grow forever

  function pickRandomTrack(excludeFilenames) {
    const lib = window.library;
    if (!lib.length) return null;
    const exclude = excludeFilenames instanceof Set ? excludeFilenames : new Set(excludeFilenames || []);
    const pool = lib.filter(t => !exclude.has(t.filename));
    const candidates = pool.length ? pool : lib;
    return candidates[Math.floor(Math.random() * candidates.length)];
  }

  // Tops up an 'auto' queue's upcoming buffer, and trims history that's
  // fallen too far behind `index` so the array doesn't grow unbounded
  // over a long session.
  function ensureAutoQueueFilled() {
    if (!queue || queue.mode !== 'auto') return;
    if (queue.index > AUTO_QUEUE_HISTORY_KEEP) {
      const drop = queue.index - AUTO_QUEUE_HISTORY_KEEP;
      queue.tracks.splice(0, drop);
      queue.index -= drop;
    }
    const recent = queue.tracks.slice(Math.max(0, queue.tracks.length - AUTO_QUEUE_AVOID_RECENT)).map(t => t.filename);
    while (queue.tracks.length - queue.index - 1 < AUTO_QUEUE_LOOKAHEAD) {
      const t = pickRandomTrack(recent);
      if (!t) return; // empty library — nothing left to buffer
      queue.tracks.push(t);
      recent.push(t.filename);
    }
  }

  // Begins (or restarts) the ambient queue for a track played outside
  // any explicit playlist, discarding whatever queue was active before
  // (playlist or auto) — this is always a deliberate fresh start.
  function startAutoQueue(filename, title, uploader) {
    queue = { tracks: [{ filename, title, uploader }], mode: 'auto', index: 0, label: null };
    ensureAutoQueueFilled();
    pushQueueToServer();
  }

  // Shared by the laptop poll and the phone timeupdate handler: fires
  // at most once per track (guarded by queueAdvancePending, reset in
  // playTrack()). Returns true if it triggered an advance.
  function maybeProactiveAdvance(duration, position) {
    // Laptop output now auto-advances server-side (music_player.py's
    // watchdog) so it keeps crossfading/queueing with no tab open at
    // all — the client only needs to drive this itself for phone-only
    // output, since the server has no control over that <audio> element.
    if (outputMode !== 'phone') return false;
    if (queueAdvancePending || !duration) return false;
    // Fade out at whichever comes first: the last synced lyric ending,
    // or the actual end of the file (covers tracks with no synced
    // lyrics, and guards against bad/overlong timestamp data).
    const effectiveEnd = (currentEffectiveEnd != null) ? Math.min(duration, currentEffectiveEnd) : duration;
    if ((effectiveEnd - position) > FADE_SECONDS) return false;
    if (queue) {
      queueAdvancePending = true;
      advanceQueue();
      return true;
    }
    // Defensive fallback — shouldn't normally happen, since playing
    // any track (see playTrack()) always establishes a queue.
    if (current && !readOnlyMode && window.library.length) {
      const t = pickRandomTrack([current.filename]);
      if (t) {
        queueAdvancePending = true;
        startAutoQueue(t.filename, t.title, t.uploader);
        playTrack(t.filename, t.title, t.uploader, { keepQueue: true });
        return true;
      }
    }
    return false;
  }


  // --- Phone-side "decks" (mirrors the laptop's two-mpv-process
  //     design in music_player.py) so the outgoing and incoming
  //     tracks can play simultaneously with independent volume. Deck
  //     A is the <audio> element already in the DOM; deck B is a
  //     bare Audio() that never needs to be attached to the tree. ---

  let phoneDecks = null;        // { A: <audio>, B: <audio> }, built once if `audio` exists
  let phoneActive = 'A';
  let phoneLoaded = false;      // mirrors backend's "nothing loaded yet" check
  let phoneUserVolume = 1.0;    // 0.0-1.0, last volume the user actually set (independent of any fade ramp)
  let phoneFadeInterval = null;
  let phoneFadeGeneration = 0;
  let lastPhoneReportAt = 0;

  function phoneOtherDeck() { return phoneActive === 'A' ? 'B' : 'A'; }
  function activePhoneAudio() { return phoneDecks ? phoneDecks[phoneActive] : null; }

  function reportPhoneStatus(immediate) {
    if (outputMode !== 'phone' && outputMode !== 'both') return;
    if (!current) return;
    const el = activePhoneAudio();
    if (!el) return;
    const now = Date.now();
    if (!immediate && now - lastPhoneReportAt < 2000) return;
    lastPhoneReportAt = now;
    postJSON('/media/music/api/phone_status', {
      filename: current.filename,
      title: current.title,
      playing: !el.paused,
      position: el.currentTime || 0,
      duration: el.duration || null,
    });
  }

  function attachPhoneDeckListeners(el) {
    el.addEventListener('timeupdate', () => {
      if (el !== activePhoneAudio()) return; // ignore the deck fading out
      reportPhoneStatus(false); // throttled — this event fires several times a second
      if (outputMode === 'phone' && !seeking) {
        seekbar.max = Math.floor(el.duration || 0);
        seekbar.value = Math.floor(el.currentTime || 0);
        document.getElementById('np-position').textContent = fmtTime(el.currentTime);
        document.getElementById('np-duration').textContent = fmtTime(el.duration);
      }
      // Proactively kick off the next track (queued, or a random pick
      // for a standalone track) a few seconds before this one naturally
      // ends, so there's still audio left to overlap with — otherwise
      // auto-advance would be a hard cut instead of a crossfade.
      // Guarded so it only fires once per track.
      maybeProactiveAdvance(el.duration, el.currentTime);
    });
    el.addEventListener('play', () => {
      if (el !== activePhoneAudio()) return;
      const playIcon = document.querySelector('#np-toggle .play-icon');
      const pauseIcon = document.querySelector('#np-toggle .pause-icon');
      if (playIcon) playIcon.style.display = 'none';
      if (pauseIcon) pauseIcon.style.display = '';
      reportPhoneStatus(true);
    });
    el.addEventListener('pause', () => {
      if (el !== activePhoneAudio()) return;
      const playIcon = document.querySelector('#np-toggle .play-icon');
      const pauseIcon = document.querySelector('#np-toggle .pause-icon');
      if (playIcon) playIcon.style.display = '';
      if (pauseIcon) pauseIcon.style.display = 'none';
      reportPhoneStatus(true);
    });
    el.addEventListener('ended', () => {
      if (el !== activePhoneAudio()) return;
      // Safety net for cases where the proactive trigger above was
      // missed (e.g. tab backgrounded, timeupdate lagged) — rarely
      // fires once the proactive trigger is working. 'both' mode is
      // advanced by the laptop-side poll instead, to avoid
      // double-advancing when both finish around the same time.
      if (outputMode !== 'phone' || queueAdvancePending) return;
      if (queue) {
        queueAdvancePending = true;
        advanceQueue();
      } else if (current && !readOnlyMode && window.library.length) {
        // Defensive fallback — shouldn't normally happen, since playing
        // any track (see playTrack()) always establishes a queue.
        const t = pickRandomTrack([current.filename]);
        if (t) {
          queueAdvancePending = true;
          startAutoQueue(t.filename, t.title, t.uploader);
          playTrack(t.filename, t.title, t.uploader, { keepQueue: true });
        }
      }
    });
  }

  function ensurePhoneDecks() {
    if (phoneDecks || !audio) return;
    const b = new Audio();
    b.preload = 'none';
    phoneDecks = { A: audio, B: b };
    attachPhoneDeckListeners(phoneDecks.A);
    attachPhoneDeckListeners(phoneDecks.B);
  }
  ensurePhoneDecks();

  // Cancels any in-flight phone-side fade and settles on whatever's
  // truly audible right now — mirrors music_player.py's
  // _cancel_current_fade(): the deck that was fading out gets
  // stopped/discarded, and the active deck's volume snaps back to
  // phoneUserVolume (it may be sitting mid-ramp).
  function cancelPhoneFade() {
    if (!phoneFadeInterval) return;
    clearInterval(phoneFadeInterval);
    phoneFadeInterval = null;
    phoneFadeGeneration++;
    if (!phoneDecks) return;
    const other = phoneDecks[phoneOtherDeck()];
    other.pause();
    other.removeAttribute('src');
    other.load();
    const active = phoneDecks[phoneActive];
    active.volume = phoneUserVolume;
  }

  function phoneStartTrack(filename, crossfade, startPosition) {
    if (!phoneDecks) return;
    cancelPhoneFade();

    const active = phoneDecks[phoneActive];

    if (!phoneLoaded || !crossfade) {
      // First track, or coming from a stopped state: just play
      // directly, no fade.
      active.pause();
      active.src = '/media/music/stream/' + encodeURIComponent(filename);
      active.currentTime = startPosition || 0;
      active.volume = phoneUserVolume;
      active.play().catch(() => {});
      phoneLoaded = true;
      return;
    }

    // Start the new track playing immediately at volume 0, flip
    // `phoneActive` right away (mirrors the backend flipping `_active`
    // immediately — the title UI already updates before any API call
    // returns), then ramp volumes in lockstep over FADE_SECONDS.
    const oldDeck = phoneActive;
    const newDeck = phoneOtherDeck();
    const oldAudio = phoneDecks[oldDeck];
    const newAudio = phoneDecks[newDeck];

    newAudio.pause();
    newAudio.src = '/media/music/stream/' + encodeURIComponent(filename);
    newAudio.currentTime = startPosition || 0;
    newAudio.volume = 0;
    newAudio.play().catch(() => {});

    phoneActive = newDeck;
    phoneLoaded = true;

    const generation = ++phoneFadeGeneration;
    const stepMs = (FADE_SECONDS * 1000) / FADE_STEPS;
    let step = 0;
    phoneFadeInterval = setInterval(() => {
      if (generation !== phoneFadeGeneration) { clearInterval(phoneFadeInterval); return; }
      step++;
      const frac = step / FADE_STEPS;
      newAudio.volume = Math.max(0, Math.min(1, phoneUserVolume * frac));
      oldAudio.volume = Math.max(0, Math.min(1, phoneUserVolume * (1 - frac)));
      if (step >= FADE_STEPS) {
        clearInterval(phoneFadeInterval);
        phoneFadeInterval = null;
        oldAudio.pause();
        oldAudio.removeAttribute('src');
        oldAudio.load();
      }
    }, stepMs);
  }

  function phoneStop() {
    if (!phoneDecks) return;
    cancelPhoneFade();
    const active = phoneDecks[phoneActive];
    active.pause();
    active.removeAttribute('src');
    active.load();
    phoneLoaded = false;
  }

  // --- Playback ---

  function playTrack(filename, title, uploader, opts) {
    if (!(opts && opts.keepQueue)) startAutoQueue(filename, title, uploader);
    queueAdvancePending = false;
    // Stop polling the outgoing track's status right away. Otherwise the
    // old 1s poll loop keeps running during the (possibly ~1.5s+) async
    // gap below — lyrics-offset lookup, then the /api/play round trip —
    // and can catch the backend still reporting the *old* track. That
    // would make pollStatus() think another device changed the song,
    // revert `current` back to the old track, and then have the new
    // track's own play request see current.filename !== filename and
    // bail out entirely — silently dropping the skip (and, if a natural
    // track-end fallback fires in the meantime, potentially falling
    // through to the random-library-track path instead of continuing
    // the playlist). startStatusPolling() resumes things once this
    // track's play request actually lands.
    stopStatusPolling();
    // Something was already playing == this is a crossfade-in, not a
    // deliberate fresh start — only the former should ever skip ahead
    // to land closer to a late first lyric.
    const crossfadingIn = !!current;
    current = { filename, title, uploader };
    currentEffectiveEnd = null; // recomputed for this track in startTrackPlayback()
    setReadOnlyMode(false);
    const dl = document.getElementById('np-download');
    if (dl) dl.style.display = 'none';
    document.getElementById('np-title').textContent = title || filename;
    document.getElementById('np-artist').textContent = uploader || '';
    const playIcon = document.querySelector('#np-toggle .play-icon');
    const pauseIcon = document.querySelector('#np-toggle .pause-icon');
    if (playIcon) playIcon.style.display = 'none';
    if (pauseIcon) pauseIcon.style.display = '';

    startTrackPlayback(filename, title, crossfadingIn);
  }
  window.playTrack = playTrack;

  async function startTrackPlayback(filename, title, crossfadingIn) {
    let startPosition = 0;
    if (crossfadingIn) startPosition = await computeLyricsStartOffset(filename);

    // If the user skipped again while the lyrics lookup was in flight,
    // a newer playTrack() call already took over — don't stomp on it.
    if (!current || current.filename !== filename) return;

    // Fire-and-forget: figure out where this track's last lyric ends,
    // so maybeProactiveAdvance() knows to fade out there instead of
    // riding out any trailing instrumental/silence to the real end of
    // the file. Not awaited — it must never delay playback starting,
    // and there's no rush since it's only needed well into the track.
    computeLyricsEndOffset(filename).then(end => {
      if (current && current.filename === filename) currentEffectiveEnd = end;
    });

    let playRequest = null;
    if (outputMode === 'laptop' || outputMode === 'both') {
      // Fire the play request, but do NOT start polling yet. postJSON
      // resolving is our only signal that the backend has actually
      // flipped decks — start polling before that and the immediate
      // GET /api/status inside startStatusPolling() can race ahead of
      // this POST landing, reading the *old* track's still-near-the-
      // end position. pollStatus() would then read that as "another
      // device changed the track," revert `current` back to the old
      // track, and — seeing it's near its end — immediately fire
      // *another* proactive advance on top of this crossfade (the
      // "fades into one song then immediately changes to another" bug).
      playRequest = postJSON('/media/music/api/play', { filename, title, start_position: startPosition })
        .catch(() => {});
    }
    if (phoneDecks && (outputMode === 'phone' || outputMode === 'both')) {
      phoneStartTrack(filename, true, startPosition);
    }
    if (playRequest) {
      await playRequest;
      // A newer local play/skip may have superseded this one while we
      // waited on the network — if so, its own startTrackPlayback call
      // owns polling now; starting it here too would let this stale
      // call's just-confirmed status re-trigger the same bogus "adopt
      // + re-advance" race described above.
      if (!current || current.filename !== filename) return;
      startStatusPolling();
    }
  }

  function togglePlay() {
    if (readOnlyMode) { postJSON('/controls/media/playpause', {}).then(() => setTimeout(checkIdleNowPlaying, 300)); return; }
    if (!current) return;
    if (outputMode === 'laptop' || outputMode === 'both') postJSON('/media/music/api/toggle', {});
    if (phoneDecks && (outputMode === 'phone' || outputMode === 'both')) {
      cancelPhoneFade();
      const el = activePhoneAudio();
      if (el.paused) el.play().catch(() => {}); else el.pause();
    }
  }

  function stopPlayback() {
    if (readOnlyMode) return; // nothing of ours to stop — it's laptop-general media
    if (outputMode === 'laptop' || outputMode === 'both') postJSON('/media/music/api/stop', {}); // also clears the server-side queue
    else if (queue) clearServerQueue();
    if (phoneDecks && (outputMode === 'phone' || outputMode === 'both')) {
      phoneStop();
      postJSON('/media/music/api/phone_status', { filename: null, title: null, playing: false, position: null, duration: null });
    }
    current = null;
    queue = null;
    queueAdvancePending = false;
    stopStatusPolling();
    resetNowPlayingUI();
    if (queuePanelOpen) renderQueuePanel();
  }

  function resetNowPlayingUI() {
    document.getElementById('np-title').textContent = 'Nothing playing';
    document.getElementById('np-artist').textContent = '';
    const playIcon = document.querySelector('#np-toggle .play-icon');
    const pauseIcon = document.querySelector('#np-toggle .pause-icon');
    if (playIcon) playIcon.style.display = '';
    if (pauseIcon) pauseIcon.style.display = 'none';
    seekbar.value = 0;
    document.getElementById('np-position').textContent = '0:00';
    document.getElementById('np-duration').textContent = '0:00';
  }

  // --- Next / Previous ---
  // music-tool source: step through the downloaded library, looping.
  // laptop-media source (Spotify/browser/etc via playerctl): defer to it.

  function shuffleArray(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
  }

  // --- Queue sync with the backend ---
  // `queue` used to be a plain variable local to whichever page called
  // playQueue() — invisible to any other page/tab sharing this same
  // script (e.g. navigating from /media/music to /media/music/lyrics),
  // so Next there fell back to plain library order instead of
  // continuing the playlist. Mirroring it server-side lets any page
  // pick up and correctly advance whatever queue is actually active —
  // playlist or ambient/auto alike.
  function pushQueueToServer() {
    if (!queue) return;
    postJSON('/media/music/api/queue', { tracks: queue.tracks, mode: queue.mode, index: queue.index, label: queue.label || null });
    if (queuePanelOpen) renderQueuePanel();
  }
  async function clearServerQueue() {
    try { await fetch('/media/music/api/queue', { method: 'DELETE' }); } catch (err) { /* ignore */ }
  }
  async function fetchServerQueue() {
    try {
      const res = await fetch('/media/music/api/queue');
      const data = await res.json();
      return data.queue || null;
    } catch (err) {
      return null;
    }
  }
  // Adopts the backend's queue as this page's own, but only if it's
  // still actually relevant to what's currently playing here — a stale
  // leftover queue (e.g. the playlist finished/was stopped elsewhere
  // and something else started since) shouldn't hijack an unrelated
  // track into looking like it's mid-playlist.
  async function adoptServerQueueIfRelevant() {
    if (queue) return;
    const remote = await fetchServerQueue();
    if (!remote || !remote.tracks || !remote.tracks.length) return;
    if (!current || remote.tracks[remote.index]?.filename !== current.filename) return;
    queue = remote;
    if (queuePanelOpen) renderQueuePanel();
  }

  // Starts playlist playback. `mode` is 'loop' (sequential, wraps) or
  // 'shuffle' (randomized order, reshuffled each time it wraps).
  // `label` is the playlist's display name, shown in the queue panel.
  function playQueue(tracks, mode, label) {
    if (!tracks.length) return;
    const list = tracks.slice();
    if (mode === 'shuffle') shuffleArray(list);
    queue = { tracks: list, mode, index: 0, label: label || null };
    pushQueueToServer();
    const t = queue.tracks[0];
    playTrack(t.filename, t.title, t.uploader, { keepQueue: true });
  }
  window.playQueue = playQueue;

  function advanceQueue(dir = 1) {
    if (!queue) return;
    if (queue.mode === 'auto') {
      if (dir > 0) {
        ensureAutoQueueFilled();
        if (queue.index + 1 >= queue.tracks.length) return; // library empty/exhausted
        queue.index += 1;
      } else {
        if (queue.index <= 0) return; // nothing earlier than what's actually been played
        queue.index -= 1;
      }
      ensureAutoQueueFilled();
    } else {
      queue.index += dir;
      if (queue.index >= queue.tracks.length) {
        queue.index = 0;
        if (queue.mode === 'shuffle') shuffleArray(queue.tracks);
      } else if (queue.index < 0) {
        queue.index = queue.tracks.length - 1;
      }
    }
    pushQueueToServer();
    const t = queue.tracks[queue.index];
    playTrack(t.filename, t.title, t.uploader, { keepQueue: true });
  }

  // Jumps directly to a specific position in the queue (used by the
  // queue-view panel — clicking any past or upcoming track in the list).
  function jumpToQueueIndex(idx) {
    if (!queue || idx === queue.index || idx < 0 || idx >= queue.tracks.length) return;
    queue.index = idx;
    if (queue.mode === 'auto') ensureAutoQueueFilled();
    pushQueueToServer();
    const t = queue.tracks[queue.index];
    playTrack(t.filename, t.title, t.uploader, { keepQueue: true });
  }

  function changeTrack(dir) {
    if (readOnlyMode) {
      postJSON(dir > 0 ? '/controls/media/next' : '/controls/media/prev', {})
        .then(() => setTimeout(checkIdleNowPlaying, 300));
      return;
    }
    // A queue exists for as long as anything of ours has played (see
    // playTrack()/startAutoQueue()) — nothing to skip to/from otherwise.
    if (queue) advanceQueue(dir);
  }
  window.nextTrack = () => changeTrack(1);
  window.prevTrack = () => changeTrack(-1);

  // --- Seek / Volume ---

  function seekTo(pos) {
    if (readOnlyMode) return;
    pos = Math.max(0, Number(pos) || 0);
    if (outputMode === 'laptop' || outputMode === 'both') postJSON('/media/music/api/seek', { position: pos });
    if (phoneDecks && (outputMode === 'phone' || outputMode === 'both')) {
      cancelPhoneFade();
      activePhoneAudio().currentTime = pos;
    }
    if (!seekbar.disabled && !seeking) seekbar.value = Math.floor(pos);
  }
  window.seekTo = seekTo;

  seekbar.addEventListener('input', () => { seeking = true; });
  seekbar.addEventListener('change', () => {
    seekTo(Number(seekbar.value));
    seeking = false;
  });

  const volumeEl = document.getElementById('np-volume');
  if (volumeEl) volumeEl.addEventListener('input', e => {
    const val = Number(e.target.value);
    if (outputMode === 'laptop' || outputMode === 'both') postJSON('/media/music/api/volume', { value: val });
    if (phoneDecks && (outputMode === 'phone' || outputMode === 'both')) {
      phoneUserVolume = val / 100;
      cancelPhoneFade();
      activePhoneAudio().volume = phoneUserVolume;
    }
  });

  // --- Output selection ---

  async function setOutput(mode) {
    const previousMode = outputMode;
    outputMode = mode;
    document.querySelectorAll('#output-select [data-output]').forEach(b => {
      b.classList.toggle('is-active', b.dataset.output === mode);
    });
    if (!current) return;

    const wasLaptop = previousMode === 'laptop' || previousMode === 'both';
    const wasPhone = previousMode === 'phone' || previousMode === 'both';
    const nowLaptop = mode === 'laptop' || mode === 'both';
    const nowPhone = mode === 'phone' || mode === 'both';
    if (wasLaptop === nowLaptop && wasPhone === nowPhone) return;

    // A device switch is immediate, not a crossfade — settle any
    // in-flight phone fade before touching anything below.
    cancelPhoneFade();

    const phoneEl = activePhoneAudio();
    let position = phoneEl ? (phoneEl.currentTime || 0) : 0;
    let playing = phoneEl ? !phoneEl.paused : false;
    if (wasLaptop) {
      try {
        const res = await fetch('/media/music/api/status');
        const s = await res.json();
        if (s.filename) { position = s.position || 0; playing = !!s.playing; }
      } catch (err) { /* laptop unreachable, fall back to phone's clock */ }
    }

    if (wasLaptop && !nowLaptop) { await postJSON('/media/music/api/stop', {}); stopStatusPolling(); }
    if (wasPhone && !nowPhone) { phoneStop(); }

    if (nowLaptop && !wasLaptop) {
      await postJSON('/media/music/api/play', { filename: current.filename, title: current.title });
      await postJSON('/media/music/api/seek', { position });
      if (!playing) await postJSON('/media/music/api/pause', {});
      startStatusPolling();
    }
    if (phoneDecks && nowPhone && !wasPhone) {
      const el = activePhoneAudio();
      el.src = '/media/music/stream/' + encodeURIComponent(current.filename);
      el.currentTime = position;
      el.volume = phoneUserVolume;
      phoneLoaded = true;
      if (playing) el.play().catch(() => {});
    }
  }
  window.setOutput = setOutput;

  // --- Laptop status polling (drives the seek bar + syncs title
  //     if another device changed the track on the laptop) ---

  function startStatusPolling() {
    stopStatusPolling();
    statusTimer = setInterval(pollStatus, 1000);
    pollStatus();
  }
  function stopStatusPolling() {
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = null;
  }
  async function pollStatus() {
    if (outputMode === 'phone') return;
    try {
      const res = await fetch('/media/music/api/status');
      const s = await res.json();
      if (!s.filename) {
        // Our own mpv instance has nothing loaded anymore (track ended,
        // stopped elsewhere, or preempted by external media starting) —
        // stop polling and let the idle watcher pick up whatever's now
        // playing on the laptop generally. If 'both' output mode had a
        // phone-side copy going too, stop that in lockstep.
        current = null;
        stopStatusPolling();
        if (phoneDecks) phoneStop();
        // The server's own watchdog (music_player.py) now owns
        // advancing the laptop-side queue on track end, so a filename
        // disappearing here just means either external media preempted
        // us, or the server hasn't advanced yet (about to, or nothing
        // left to play). Ask now_playing to tell the two apart, but
        // don't advance the queue ourselves — that would race the
        // server's own advance and risk a double-skip.
        try {
          const res2 = await fetch('/media/music/api/now_playing');
          const np = await res2.json();
          if (np.source === 'laptop-media') { queue = null; applyNowPlaying(np); return; }
        } catch (err) { /* ignore */ }
        resetNowPlayingUI();
        checkIdleNowPlaying();
        return;
      }
      if (!current || current.filename !== s.filename) {
        // Another device changed the track — adopt it.
        const match = window.library.find(t => t.filename === s.filename);
        current = { filename: s.filename, title: s.title, uploader: match && match.uploader };
        document.getElementById('np-title').textContent = s.title || s.filename;
        document.getElementById('np-artist').textContent = (match && match.uploader) || '';
        if (!queue) await adoptServerQueueIfRelevant();
      }
      // Proactively kick off the next track (queued, or a random pick
      // for a standalone track) a few seconds before this one naturally
      // ends, so the crossfade has something left to overlap with
      // instead of waiting for a hard stop. Guarded so it only fires
      // once per track (reset in playTrack()).
      if (maybeProactiveAdvance(s.duration, s.position || 0)) return;
      const playIcon = document.querySelector('#np-toggle .play-icon');
      const pauseIcon = document.querySelector('#np-toggle .pause-icon');
      if (playIcon) playIcon.style.display = s.playing ? 'none' : '';
      if (pauseIcon) pauseIcon.style.display = s.playing ? '' : 'none';
      if (!seeking) {
        if (s.duration) seekbar.max = Math.floor(s.duration);
        seekbar.value = Math.floor(s.position || 0);
        document.getElementById('np-position').textContent = fmtTime(s.position);
        document.getElementById('np-duration').textContent = fmtTime(s.duration);
      }
    } catch (err) { /* laptop unreachable, ignore */ }
  }

  // --- Restore on load + continuous idle sync ---

  function setReadOnlyMode(readOnly) {
    readOnlyMode = readOnly;
    seekbar.disabled = false; // seeking stays available; laptop-media just won't accept phone-side seeks
    const stopBtn = document.getElementById('np-stop');
    if (stopBtn) stopBtn.style.display = readOnly ? 'none' : '';
    document.querySelectorAll('#output-select [data-output]').forEach(b => { b.disabled = readOnly; });
  }

  function applyTransportState(s) {
    const playIcon = document.querySelector('#np-toggle .play-icon');
    const pauseIcon = document.querySelector('#np-toggle .pause-icon');
    if (playIcon) playIcon.style.display = s.playing ? 'none' : '';
    if (pauseIcon) pauseIcon.style.display = s.playing ? '' : 'none';
    if (s.duration) seekbar.max = Math.floor(s.duration);
    seekbar.value = Math.floor(s.position || 0);
    document.getElementById('np-position').textContent = fmtTime(s.position);
    document.getElementById('np-duration').textContent = fmtTime(s.duration);
  }

  function applyNowPlaying(s) {
    const downloadBtn = document.getElementById('np-download');
    const lyricsBtn = document.getElementById('np-lyrics');
    const queueWrap = document.getElementById('music-queue-wrap');

    if (s.source === 'music-tool') {
      current = { filename: s.filename, title: s.title };
      const match = window.library.find(t => t.filename === s.filename);
      document.getElementById('np-title').textContent = s.title || s.filename;
      document.getElementById('np-artist').textContent = (match && match.uploader) || '';
      if (downloadBtn) downloadBtn.style.display = 'none';
      if (lyricsBtn) lyricsBtn.style.display = '';
      if (queueWrap) queueWrap.style.display = '';
      setReadOnlyMode(false);
      applyTransportState(s);
      startStatusPolling();
      return;
    }

    if (s.source === 'laptop-media') {
      document.getElementById('np-title').textContent = s.title;
      document.getElementById('np-artist').textContent = [s.artist, s.album].filter(Boolean).join(' \u00b7 ');
      if (downloadBtn) {
        downloadBtn.style.display = '';
        downloadBtn.disabled = false;
        downloadBtn.textContent = 'Download to library';
      }
      // Hide queue and lyrics buttons for non-local music
      if (lyricsBtn) lyricsBtn.style.display = 'none';
      if (queueWrap) queueWrap.style.display = 'none';
      setReadOnlyMode(true);
      applyTransportState(s);
      return;
    }

    if (downloadBtn) downloadBtn.style.display = 'none';
    if (lyricsBtn) lyricsBtn.style.display = 'none';
    if (queueWrap) queueWrap.style.display = 'none';
    setReadOnlyMode(false);
    resetNowPlayingUI();
  }

  async function downloadCurrentlyPlaying() {
    const btn = document.getElementById('np-download');
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = 'Downloading\u2026';
    try {
      const data = await postJSON('/media/music/api/download_current', {});
      if (data.status === 'error') {
        btn.disabled = false;
        btn.textContent = 'Download to library';
        alert(data.message || 'Download failed.');
        return;
      }
      btn.textContent = 'Downloaded \u2713';
      await loadLibrary();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Download to library';
      alert('Download failed (network error).');
    }
  }
  window.downloadCurrentlyPlaying = downloadCurrentlyPlaying;
  window.togglePlay = togglePlay;
  window.stopPlayback = stopPlayback;

  // Runs continuously — on every page with the player bar — so a
  // laptop-media track that starts after load still shows up, and so
  // every open tab/device notices changes made elsewhere. Backs off
  // on the 1s status poll while `current` is set (that already owns
  // the display), but keeps checking `now_playing` regardless so a
  // switch between "our track" and "general laptop media" is caught.
  function startIdleWatcher() {
    if (idleWatcher) return;
    idleWatcher = setInterval(checkIdleNowPlaying, 2000);
  }
  async function checkIdleNowPlaying() {
    try {
      const res = await fetch('/media/music/api/now_playing');
      // Always make this call, even while our own track owns the UI:
      // it's also how the backend learns whether laptop-media just
      // started, so it can preempt our track if so. But only *apply*
      // the result here when nothing of ours already owns the display
      // (the 1s /api/status poll in pollStatus() does that instead,
      // and will pick up the preemption within a second via its own
      // "filename disappeared" check).
      if (current && !readOnlyMode) {
        if (!queue) await adoptServerQueueIfRelevant();
        return;
      }
      const s = await res.json();
      applyNowPlaying(s);
      if (!queue) await adoptServerQueueIfRelevant();
    } catch (err) { /* laptop unreachable, ignore */ }
  }

  async function initFromStatus() {
    try {
      const res = await fetch('/media/music/api/now_playing');
      const s = await res.json();
      applyNowPlaying(s);
      await adoptServerQueueIfRelevant();
    } catch (err) { /* laptop unreachable on load, ignore */ }
    startIdleWatcher();
  }

  // --- Queue-view panel ---
  // Shows whatever's actually in `queue` right now — a playlist
  // (loop/shuffle) or the ambient auto queue — with real play history
  // behind the current track and, for auto mode, the pre-shuffled
  // "up next" buffer ahead of it. Present on both the full and mini
  // player bars (same element ids), so it works wherever the bar does.

  function escapeQueueHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function queueLabelText() {
    if (!queue || !queue.tracks.length) return 'Nothing queued';
    if (queue.mode === 'loop') return queue.label ? `${queue.label} \u00b7 looping` : 'Looping playlist';
    if (queue.mode === 'shuffle') return queue.label ? `${queue.label} \u00b7 shuffling` : 'Shuffling playlist';
    return 'Shuffling your library';
  }

  function renderQueuePanel() {
    const listEl = document.getElementById('np-queue-list');
    const labelEl = document.getElementById('np-queue-label');
    if (!listEl || !labelEl) return;
    labelEl.textContent = queueLabelText();
    if (!queue || !queue.tracks.length) {
      listEl.innerHTML = '<div class="music-queue__empty">Play something to start a queue.</div>';
      return;
    }
    listEl.innerHTML = queue.tracks.map((t, i) => {
      const cls = i === queue.index ? 'is-current' : (i < queue.index ? 'is-past' : '');
      const marker = i === queue.index ? '\u266b ' : '';
      return `<div class="music-queue__item ${cls}" data-index="${i}">
        <span class="music-queue__title">${marker}${escapeQueueHtml(t.title || t.filename)}</span>
        <span class="music-queue__meta">${escapeQueueHtml(t.uploader || '')}</span>
      </div>`;
    }).join('');
    const currentEl = listEl.querySelector('.is-current');
    if (currentEl) currentEl.scrollIntoView({ block: 'nearest' });
  }

  const queueTrigger = document.getElementById('np-queue-trigger');
  const queuePanel = document.getElementById('np-queue-panel');

  function openQueuePanel() {
    if (!queuePanel || !queueTrigger) return;
    queuePanelOpen = true;
    queuePanel.hidden = false;
    queueTrigger.setAttribute('aria-expanded', 'true');
    renderQueuePanel();
    document.addEventListener('click', onQueueOutsideClick, true);
    document.addEventListener('keydown', onQueueKeydown, true);
  }
  function closeQueuePanel() {
    if (!queuePanel || !queueTrigger) return;
    queuePanelOpen = false;
    queuePanel.hidden = true;
    queueTrigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', onQueueOutsideClick, true);
    document.removeEventListener('keydown', onQueueKeydown, true);
  }
  function onQueueOutsideClick(e) {
    if (queuePanel && !queuePanel.contains(e.target) && e.target !== queueTrigger) closeQueuePanel();
  }
  function onQueueKeydown(e) {
    if (e.key === 'Escape') { closeQueuePanel(); queueTrigger.focus(); }
  }

  if (queueTrigger && queuePanel) {
    queueTrigger.addEventListener('click', () => { queuePanelOpen ? closeQueuePanel() : openQueuePanel(); });
    queuePanel.addEventListener('click', e => {
      const item = e.target.closest('.music-queue__item');
      if (!item || readOnlyMode) return;
      const idx = Number(item.dataset.index);
      if (Number.isNaN(idx)) return;
      jumpToQueueIndex(idx);
      closeQueuePanel();
    });
  }

  // --- Adjust page bottom padding to the player's real height, so
  //     it never covers content (height varies by breakpoint/state) ---
  function trackPlayerHeight() {
    const set = () => document.documentElement.style.setProperty('--player-h', bar.offsetHeight + 'px');
    set();
    if (window.ResizeObserver) new ResizeObserver(set).observe(bar);
    else window.addEventListener('resize', set);
  }

  document.getElementById('np-toggle').addEventListener('click', togglePlay);
  document.getElementById('np-next').addEventListener('click', () => changeTrack(1));
  document.getElementById('np-prev').addEventListener('click', () => changeTrack(-1));
  const stopBtnEl = document.getElementById('np-stop');
  if (stopBtnEl) stopBtnEl.addEventListener('click', stopPlayback);
  const downloadBtnEl = document.getElementById('np-download');
  if (downloadBtnEl) downloadBtnEl.addEventListener('click', downloadCurrentlyPlaying);
  document.querySelectorAll('#output-select [data-output]').forEach(b => {
    b.addEventListener('click', () => setOutput(b.dataset.output));
  });

  trackPlayerHeight();
  (async () => {
    await loadLibrary();
    await initFromStatus();
  })();
})();
