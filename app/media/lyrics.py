import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from app.media import music_library

_lock = threading.Lock()

# Public, no-auth-required deployment of github.com/Wilooper/Lyrica.
# Overridable via app.config["LYRICS_API_BASE"] (e.g. to point at a
# self-hosted instance instead).
DEFAULT_API_BASE = "https://wilooper-lyrica.hf.space"

_LYRICS_SUBDIR = "lyrics"


class LyricsError(Exception):
    pass


def _api_base():
    try:
        from flask import current_app
        return (current_app.config.get("LYRICS_API_BASE") or DEFAULT_API_BASE).rstrip("/")
    except RuntimeError:
        return DEFAULT_API_BASE


def _lyrics_dir():
    d = os.path.join(music_library.get_music_dir(), _LYRICS_SUBDIR)
    os.makedirs(d, exist_ok=True)
    return d


def _lyrics_path(filename):
    """Lyrics are keyed off the track's filename stem, so renaming the
    mp3 on disk would orphan them — same tradeoff music_library already
    makes for its own index."""
    safe_name = os.path.basename(filename)
    stem = os.path.splitext(safe_name)[0]
    return os.path.join(_lyrics_dir(), stem + ".json")


def has_lyrics(filename):
    return os.path.isfile(_lyrics_path(filename))


def load_lyrics(filename):
    path = _lyrics_path(filename)
    if not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError):
        return None


def save_lyrics(filename, data):
    with _lock:
        with open(_lyrics_path(filename), "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)


def delete_lyrics(filename):
    path = _lyrics_path(filename)
    if os.path.isfile(path):
        try:
            os.remove(path)
        except OSError:
            pass


def fetch_lyrics(artist, title, timeout=15):
    """
    Query the Lyrica API (github.com/Wilooper/Lyrica) for lyrics,
    preferring a timestamped (LRC-style) result but falling back to
    whatever plain lyrics it can find. Returns a plain dict, doesn't
    touch disk — pair with save_lyrics() to persist it.
    """
    if not title or not title.strip():
        raise LyricsError("Missing title")
    artist = (artist or "").strip()
    title = title.strip()

    params = {
        "artist": artist,
        "song": title,
        "timestamps": "true",
        "fast": "true",
    }
    url = f"{_api_base()}/lyrics/?{urllib.parse.urlencode(params)}"

    try:
        req = urllib.request.Request(url, headers={"User-Agent": "evo-lab-music/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        raise LyricsError(f"Lyrics API returned {exc.code}")
    except urllib.error.URLError as exc:
        raise LyricsError(f"Lyrics lookup failed: {exc.reason}")
    except TimeoutError:
        raise LyricsError("Lyrics lookup timed out")

    try:
        payload = json.loads(raw.decode("utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise LyricsError("Lyrics API returned invalid JSON")

    if payload.get("status") != "success" or not payload.get("data"):
        raise LyricsError(f'No lyrics found for "{artist} {title}"'.strip())

    data = payload["data"]
    timed = data.get("timed_lyrics") or []
    plain = data.get("plain_lyrics") or data.get("lyrics") or ""

    if not timed and not plain:
        raise LyricsError(f'No lyrics found for "{artist} {title}"'.strip())

    return {
        "artist": data.get("artist") or artist or None,
        "title": data.get("title") or title,
        "source": data.get("source"),
        "synced": bool(timed),
        "plain_lyrics": plain,
        # start_ms/end_ms rather than Lyrica's start_time/end_time, so
        # the frontend has one obvious, self-describing shape to read.
        "timed_lyrics": [
            {
                "text": line.get("text", ""),
                "start_ms": line.get("start_time"),
                "end_ms": line.get("end_time"),
            }
            for line in timed
        ],
        "fetched_at": time.time(),
    }


def fetch_and_save(filename, artist, title):
    data = fetch_lyrics(artist, title)
    save_lyrics(filename, data)
    return data


def try_fetch_and_save(filename, artist, title):
    """Best-effort variant for the auto-fetch-on-download path: swallow
    lookup failures instead of raising, since a missing lyrics match
    should never fail the download itself."""
    try:
        return fetch_and_save(filename, artist, title)
    except LyricsError:
        return None
