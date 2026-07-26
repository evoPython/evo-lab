import itertools
import json
import os
import shutil
import socket
import subprocess
import threading
import time

from flask import current_app

# How long a crossfade takes, and how many volume steps it's broken into.
# Keep FADE_SECONDS equal to the FADE_SECONDS constant in music-player.js so
# the frontend's proactive "start the next track early" trigger lines up
# with the backend's actual fade duration.
FADE_SECONDS = 1.75
FADE_STEPS = 30

DECKS = ("A", "B")
SOCK_PATHS = {
    "A": "/tmp/evo-music-mpv-A.sock",
    "B": "/tmp/evo-music-mpv-B.sock",
}

# Serializes the public operations (play/pause/resume/toggle/seek/
# set_volume/stop) against each other. Deliberately NOT held for the
# full duration of a crossfade — _run_fade() sleeps across ~3 seconds
# of small steps, and an in-flight fade must be cancellable by a
# subsequent operation (e.g. a rapid second skip) rather than blocking
# behind it.
_op_lock = threading.RLock()

_req_id = itertools.count(1)
_spawn_lock = threading.Lock()

_procs = {"A": None, "B": None}
_current = {
    "A": {"filename": None, "title": None},
    "B": {"filename": None, "title": None},
}
_active = "A"
_user_volume = 100.0  # last volume the user actually set, independent of any in-progress fade ramp

_fade_thread = None
_fade_cancel = threading.Event()


class PlayerError(Exception):
    pass


# --- Playlist queue state ---
# The actual audio decks above are already shared server-side (that's
# why /media/music works at all across devices), but which queue is
# active, in what order, and at what index was previously tracked only
# as a plain JS variable in whichever single page started it —
# invisible to every other page/tab, including ones loading the exact
# same shared music-player.js (e.g. navigating from /media/music to
# /media/music/lyrics). Tracking it here makes it visible to any page
# that asks, and is what the "view current queue" panel reads too.
#
# mode is one of:
#   "loop"    — an explicit playlist, sequential, wraps at the end
#   "shuffle" — an explicit playlist, randomized order, reshuffled on wrap
#   "auto"    — no explicit playlist: an ambient queue built on the fly.
#               tracks behind `index` are what's actually been played
#               (so Previous replays real history instead of a fresh
#               random pick), tracks ahead of it are a pre-shuffled
#               "up next" buffer the frontend keeps topped up.
# label is an optional display name (e.g. the playlist's name) for the
# queue-viewing UI; None for "auto" mode.
_queue_lock = threading.Lock()
_queue_state = None  # {"tracks": [...], "mode": "loop"|"shuffle"|"auto", "index": 0, "label": str|None}


def set_queue(tracks, mode, index=0, label=None):
    global _queue_state
    with _queue_lock:
        _queue_state = {"tracks": tracks, "mode": mode, "index": index, "label": label}


def update_queue_index(index):
    global _queue_state
    with _queue_lock:
        if _queue_state is not None:
            _queue_state["index"] = index


def clear_queue():
    global _queue_state
    with _queue_lock:
        _queue_state = None


def get_queue():
    with _queue_lock:
        return _queue_state


LATE_LYRIC_THRESHOLD_SECONDS = 5
LYRIC_LEAD_IN_SECONDS = 2
LYRIC_LEAD_OUT_SECONDS = 2

# Mirrors the frontend's auto-queue tuning (music-player.js) — used
# only for the server-side watchdog's own random picks in 'auto' mode.
AUTO_QUEUE_AVOID_RECENT = 15

_advance_pending = False  # per-track guard, reset in play()
_watchdog_started = False
_watchdog_lock = threading.Lock()


def _lyrics_bounds(filename):
    """(start_offset, effective_end) from saved synced lyrics, or
    (0, None) if there's nothing usable. effective_end is None to mean
    "use the real file duration"."""
    try:
        from app.media import lyrics as lyrics_mod
        data = lyrics_mod.load_lyrics(filename)
    except Exception:
        return 0, None
    if not data or not data.get("synced"):
        return 0, None
    lines = data.get("timed_lyrics") or []
    if not lines:
        return 0, None

    start = 0
    first_ms = lines[0].get("start_ms")
    if first_ms is not None and first_ms >= LATE_LYRIC_THRESHOLD_SECONDS * 1000:
        start = max(0.0, first_ms / 1000 - LYRIC_LEAD_IN_SECONDS)

    end = None
    last_ms = lines[-1].get("end_ms")
    if last_ms is not None:
        end = max(0.0, last_ms / 1000 - LYRIC_LEAD_OUT_SECONDS)

    return start, end


def _pick_random_track(exclude_filenames):
    from app.media import music_library
    lib = music_library.list_tracks()
    if not lib:
        return None
    exclude = set(exclude_filenames or [])
    pool = [t for t in lib if t["filename"] not in exclude]
    candidates = pool or lib
    import random
    return random.choice(candidates)


def _advance_queue():
    """Pick the next track from _queue_state (mirrors advanceQueue() in
    music-player.js) and start it playing. Returns the track dict, or
    None if there's nothing to advance to."""
    global _queue_state
    with _queue_lock:
        q = _queue_state
        if not q:
            return None
        if q["mode"] == "auto":
            recent = [t["filename"] for t in q["tracks"][-AUTO_QUEUE_AVOID_RECENT:]]
            nxt = _pick_random_track(recent)
            if not nxt:
                return None
            q["tracks"].append(nxt)
            q["index"] = len(q["tracks"]) - 1
        else:
            q["index"] += 1
            if q["index"] >= len(q["tracks"]):
                q["index"] = 0
                if q["mode"] == "shuffle":
                    import random
                    random.shuffle(q["tracks"])
        track = q["tracks"][q["index"]]

    start_offset, _ = _lyrics_bounds(track["filename"])
    play(track["filename"], title=track.get("title"), crossfade=True, start_position=start_offset)
    return track


def _watchdog_loop(app):
    global _advance_pending
    while True:
        time.sleep(1)
        try:
            with app.app_context():
                s = status()
                filename = s.get("filename")
                if not filename or not s.get("playing"):
                    continue
                position = s.get("position")
                duration = s.get("duration")
                if position is None or not duration:
                    continue
                _, effective_end = _lyrics_bounds(filename)
                end = min(duration, effective_end) if effective_end is not None else duration
                if (end - position) > FADE_SECONDS:
                    _advance_pending = False
                    continue
                if _advance_pending:
                    continue
                _advance_pending = True
                if not _advance_queue():
                    # Nothing queued (shouldn't normally happen) — fall
                    # back to a random library pick so playback doesn't
                    # just stop dead.
                    nxt = _pick_random_track([filename])
                    if nxt:
                        set_queue([nxt], "auto", 0, None)
                        start_offset, _ = _lyrics_bounds(nxt["filename"])
                        play(nxt["filename"], title=nxt.get("title"), crossfade=True, start_position=start_offset)
        except Exception:
            # Watchdog must never die — a bad track/lyrics lookup should
            # just be skipped, not kill auto-advance for the rest of the session.
            pass


def ensure_watchdog_started(app):
    """Starts the background auto-advance thread once per process. Safe
    to call on every /music/api/play — cheap no-op after the first time."""
    global _watchdog_started
    with _watchdog_lock:
        if _watchdog_started:
            return
        _watchdog_started = True
        threading.Thread(target=_watchdog_loop, args=(app,), daemon=True).start()


def _other(deck):
    return "B" if deck == "A" else "A"


def _ensure_running(deck):
    proc = _procs[deck]
    if proc and proc.poll() is None:
        return
    if shutil.which("mpv") is None:
        raise PlayerError("mpv not found (needed to play music on the laptop)")
    with _spawn_lock:
        proc = _procs[deck]
        if proc and proc.poll() is None:
            return
        sock_path = SOCK_PATHS[deck]
        if os.path.exists(sock_path):
            try:
                os.remove(sock_path)
            except OSError:
                pass
        _procs[deck] = subprocess.Popen(
            [
                "mpv", "--idle=yes", "--no-video", "--no-terminal",
                f"--input-ipc-server={sock_path}",
            ],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        for _ in range(50):
            if os.path.exists(sock_path):
                return
            time.sleep(0.1)
        raise PlayerError("mpv did not create its IPC socket in time")


def _command(deck, cmd):
    """Send one JSON-IPC command to a deck's mpv instance and return its 'data' field."""
    _ensure_running(deck)
    rid = next(_req_id)
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(3)
    try:
        sock.connect(SOCK_PATHS[deck])
        sock.sendall((json.dumps({"command": cmd, "request_id": rid}) + "\n").encode())

        buf = b""
        deadline = time.time() + 3
        while time.time() < deadline:
            try:
                chunk = sock.recv(4096)
            except socket.timeout:
                break
            if not chunk:
                break
            buf += chunk
            for line in buf.split(b"\n"):
                if not line.strip():
                    continue
                try:
                    data = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if data.get("request_id") == rid:
                    err = data.get("error")
                    if err not in (None, "success"):
                        raise PlayerError(err)
                    return data.get("data")
        raise PlayerError("mpv IPC timed out")
    except OSError as exc:
        raise PlayerError(f"mpv IPC error: {exc}")
    finally:
        sock.close()


def _get_property(deck, name, default=None):
    try:
        return _command(deck, ["get_property", name])
    except PlayerError:
        return default


def _abs_path_for(filename):
    music_dir = current_app.config["MUSIC_DIR"]
    return os.path.join(music_dir, os.path.basename(filename))


def _cancel_current_fade():
    """Cancel any in-flight crossfade and settle on whatever's truly
    audible right now: the currently-inactive deck is force-stopped,
    and the active deck's volume is snapped back to _user_volume (it
    may be sitting mid-ramp). Must be called while holding _op_lock.
    """
    global _fade_thread
    if not (_fade_thread and _fade_thread.is_alive()):
        _fade_thread = None
        return
    _fade_cancel.set()
    _fade_thread.join()
    _fade_thread = None

    inactive = _other(_active)
    try:
        _command(inactive, ["stop"])
    except PlayerError:
        pass
    _current[inactive] = {"filename": None, "title": None}
    try:
        _command(_active, ["set_property", "volume", _user_volume])
    except PlayerError:
        pass


def _run_fade(old_deck, new_deck):
    """Background thread body: ramp new_deck 0 -> _user_volume while
    ramping old_deck _user_volume -> 0 in lockstep, then stop old_deck.
    Bails out immediately (leaving deck state alone) if cancelled —
    the cancelling caller is responsible for settling deck state.
    """
    interval = FADE_SECONDS / FADE_STEPS
    target = _user_volume
    for i in range(1, FADE_STEPS + 1):
        if _fade_cancel.is_set():
            return
        frac = i / FADE_STEPS
        try:
            _command(new_deck, ["set_property", "volume", target * frac])
            _command(old_deck, ["set_property", "volume", target * (1 - frac)])
        except PlayerError:
            pass
        if _fade_cancel.wait(interval):
            return
    try:
        _command(old_deck, ["stop"])
    except PlayerError:
        pass
    _current[old_deck] = {"filename": None, "title": None}


def _seek_when_ready(deck, position, attempts=20, interval=0.05):
    """Best-effort: `loadfile` returns as soon as mpv *queues* the load,
    not once the file is actually loaded — sending time-pos right away
    can hit mpv before it has anything to seek within. Poll briefly for
    the file to become seekable (bounded to ~1s total) and then seek.

    Deliberately swallows all errors and never raises: this is called
    strictly after the caller has already committed the deck's
    _current/_active bookkeeping, specifically so a seek hiccup here
    (e.g. this mpv build rejecting something, a slow-to-load file, a
    momentary IPC blip) can never again leave that bookkeeping out of
    sync with reality. Worst case if this fails outright: the track
    just starts from 0 instead of the lyric-aware offset — silent
    degradation instead of a broken deck.
    """
    for _ in range(attempts):
        try:
            dur = _command(deck, ["get_property", "duration"])
        except PlayerError:
            dur = None
        if dur:
            break
        time.sleep(interval)
    try:
        _command(deck, ["set_property", "time-pos", position])
    except PlayerError:
        pass


def play(filename, title=None, crossfade=True, start_position=None):
    path = _abs_path_for(filename)
    if not os.path.isfile(path):
        raise PlayerError(f"{filename} not found in library")

    if start_position is not None:
        try:
            start_position = max(0.0, float(start_position))
        except (TypeError, ValueError):
            start_position = None

    global _active, _fade_thread, _advance_pending
    _advance_pending = False
    with _op_lock:
        _cancel_current_fade()

        active = _active
        nothing_loaded = _current[active]["filename"] is None

        if nothing_loaded or not crossfade:
            _command(active, ["loadfile", path, "replace"])
            _command(active, ["set_property", "pause", False])
            _command(active, ["set_property", "volume", _user_volume])
            # Commit bookkeeping BEFORE attempting the optional seek —
            # a seek failure below must never be able to leave _current
            # out of sync with what mpv actually has loaded (that
            # desync is what previously broke subsequent play/next
            # calls on tracks with a lyrics-aware start_position).
            _current[active] = {"filename": filename, "title": title or filename}
            if start_position:
                _seek_when_ready(active, start_position)
            return

        # Load the new file into the inactive deck at volume 0, flip
        # `_active` immediately so status()/UI reflect the new track
        # right away, then ramp the crossfade in a background thread.
        # If the caller determined (from timestamped lyrics) that this
        # track's audible content doesn't start until a few seconds in,
        # start_position skips the dead air so the fade-in doesn't land
        # on silence.
        inactive = _other(active)
        _command(inactive, ["set_property", "volume", 0])
        _command(inactive, ["loadfile", path, "replace"])
        _command(inactive, ["set_property", "pause", False])
        # Same ordering rule as above: commit bookkeeping first.
        _current[inactive] = {"filename": filename, "title": title or filename}

        old_deck = active
        new_deck = inactive
        _active = new_deck

        if start_position:
            # Deck is still at volume 0 here, so this brief (~1s worst
            # case) wait-and-seek is inaudible — safe to do before
            # kicking off the fade-in ramp below.
            _seek_when_ready(inactive, start_position)

        _fade_cancel.clear()
        _fade_thread = threading.Thread(
            target=_run_fade, args=(old_deck, new_deck), daemon=True
        )
        _fade_thread.start()


def pause():
    with _op_lock:
        _cancel_current_fade()
        _command(_active, ["set_property", "pause", True])


def resume():
    with _op_lock:
        _cancel_current_fade()
        _command(_active, ["set_property", "pause", False])


def toggle():
    with _op_lock:
        _cancel_current_fade()
        _command(_active, ["cycle", "pause"])


def stop():
    with _op_lock:
        _cancel_current_fade()
        try:
            _command(_active, ["stop"])
        except PlayerError:
            pass
        try:
            _command(_other(_active), ["stop"])
        except PlayerError:
            pass
        _current["A"] = {"filename": None, "title": None}
        _current["B"] = {"filename": None, "title": None}


def seek(position_seconds):
    try:
        pos = max(0.0, float(position_seconds))
    except (TypeError, ValueError):
        raise PlayerError("Invalid seek position")
    with _op_lock:
        _cancel_current_fade()
        _command(_active, ["set_property", "time-pos", pos])


def set_volume(value):
    global _user_volume
    try:
        vol = max(0.0, min(100.0, float(value)))
    except (TypeError, ValueError):
        raise PlayerError("Invalid volume")
    with _op_lock:
        _user_volume = vol
        _cancel_current_fade()
        _command(_active, ["set_property", "volume", vol])


def status():
    active = _active
    proc = _procs[active]
    if not (proc and proc.poll() is None):
        return {
            "running": False, "playing": False,
            "filename": None, "title": None,
            "position": None, "duration": None, "volume": _user_volume,
        }

    filename = _current[active]["filename"]
    title = _current[active]["title"]

    idle = _get_property(active, "idle-active", False)
    if idle or not filename:
        return {
            "running": True, "playing": False,
            "filename": None, "title": None,
            "position": None, "duration": None,
            # Report _user_volume, not the deck's live mpv volume: that
            # may be mid-ramp during a fade, and the UI slider shouldn't
            # visibly jump around while a crossfade is in progress.
            "volume": _user_volume,
        }

    paused = _get_property(active, "pause", True)
    return {
        "running": True,
        "playing": not paused,
        "filename": filename,
        "title": title,
        "position": _get_property(active, "time-pos"),
        "duration": _get_property(active, "duration"),
        "volume": _user_volume,
    }
