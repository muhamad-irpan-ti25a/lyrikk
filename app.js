// ====== KONFIGURASI ======
const CLIENT_ID = "5844a51a847c40de879a1eb90695e2ca";
const REDIRECT_URI = "http://127.0.0.1:5500/index.html";
const SCOPES = "user-read-currently-playing user-read-playback-state";
let lyricOffset = 0; // ms. tekan ] = lirik lebih cepat, [ = lebih lambat

const $lines = document.getElementById("lines");
const $meta = document.getElementById("meta");
const $login = document.getElementById("login");

// ====== LOGIN SPOTIFY (PKCE, tanpa client secret) ======
const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function startLogin() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(64)));
  const challenge = b64url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  localStorage.setItem("verifier", verifier);
  const p = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    code_challenge_method: "S256",
    code_challenge: challenge,
  });
  location.href = "https://accounts.spotify.com/authorize?" + p;
}

async function tokenRequest(params) {
  const r = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  });
  if (!r.ok) throw new Error("token " + r.status);
  const d = await r.json();
  localStorage.setItem("access_token", d.access_token);
  if (d.refresh_token) localStorage.setItem("refresh_token", d.refresh_token);
  localStorage.setItem("expires_at", Date.now() + d.expires_in * 1000 - 60000);
}

async function handleCallback() {
  const code = new URLSearchParams(location.search).get("code");
  if (!code) return;
  history.replaceState({}, "", REDIRECT_URI);
  await tokenRequest({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: localStorage.getItem("verifier"),
  });
}

async function getToken() {
  const access = localStorage.getItem("access_token");
  if (access && Date.now() < Number(localStorage.getItem("expires_at") || 0))
    return access;
  const rt = localStorage.getItem("refresh_token");
  if (!rt) return null;
  try {
    await tokenRequest({ grant_type: "refresh_token", refresh_token: rt });
    return localStorage.getItem("access_token");
  } catch {
    ["access_token", "refresh_token", "expires_at"].forEach((k) =>
      localStorage.removeItem(k),
    );
    return null;
  }
}

// ====== AMBIL LAGU YANG SEDANG DIPUTAR ======
let sync = { progress: 0, at: 0, playing: false };
let track = null;
let lyrics = [];
let activeIdx = -1;
let generation = 0;
let pollDelay = 2000;

async function poll() {
  try {
    const token = await getToken();
    if (!token) {
      $login.hidden = false;
    } else {
      $login.hidden = true;
      const r = await fetch(
        "https://api.spotify.com/v1/me/player/currently-playing",
        {
          headers: { Authorization: "Bearer " + token },
        },
      );
      if (r.status === 429) {
        pollDelay = Number(r.headers.get("Retry-After") || 5) * 1000;
      } else if (r.status === 401) {
        localStorage.removeItem("expires_at");
      } else if (r.status === 204 || r.status === 202) {
        sync.progress = nowMs();
        sync.at = performance.now();
        sync.playing = false;
      } else if (r.ok) {
        pollDelay = 2000;
        const d = await r.json();
        if (d.item && d.currently_playing_type === "track") {
          sync = {
            progress: d.progress_ms,
            at: performance.now(),
            playing: d.is_playing,
          };
          if (!track || track.id !== d.item.id) {
            onTrackChange({
              id: d.item.id,
              title: d.item.name,
              artist: d.item.artists[0].name,
              album: d.item.album.name,
              duration: Math.round(d.item.duration_ms / 1000),
            });
          }
        }
      }
    }
  } catch (e) {
    console.error(e);
  }
  setTimeout(poll, pollDelay);
}

async function onTrackChange(t) {
  track = t;
  lyrics = [];
  activeIdx = -1;
  const gen = ++generation;
  $meta.textContent = `${t.title} — ${t.artist}`;
  resetLines();
  pushLine([{ cls: "comment", text: `// ${t.title} - ${t.artist}` }], 1200);

  const found = await fetchLyrics(t);
  if (gen !== generation) return; // lagu sudah ganti lagi
  lyrics = found;
  if (!found.length)
    pushLine([{ cls: "comment", text: "// lirik tidak ditemukan" }], 800);
}

// ====== AMBIL LIRIK BERTIMESTAMP (LRCLIB) ======
async function fetchLyrics(t) {
  try {
    const q = new URLSearchParams({
      track_name: t.title,
      artist_name: t.artist,
      album_name: t.album,
      duration: t.duration,
    });
    const r = await fetch("https://lrclib.net/api/get?" + q);
    let d = r.ok ? await r.json() : null;
    if (!d || !d.syncedLyrics) {
      const s = await fetch(
        "https://lrclib.net/api/search?" +
          new URLSearchParams({ track_name: t.title, artist_name: t.artist }),
      );
      if (s.ok) {
        const arr = await s.json();
        d =
          arr.find(
            (x) => x.syncedLyrics && Math.abs(x.duration - t.duration) < 5,
          ) ||
          arr.find((x) => x.syncedLyrics) ||
          null;
      }
    }
    return d && d.syncedLyrics ? parseLrc(d.syncedLyrics) : [];
  } catch {
    return [];
  }
}

function parseLrc(s) {
  const out = [];
  for (const row of s.split("\n")) {
    const m = row.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/);
    if (m)
      out.push({
        t: (Number(m[1]) * 60 + Number(m[2])) * 1000,
        text: m[3].trim(),
      });
  }
  return out.sort((a, b) => a.t - b.t);
}

// ====== UBAH BARIS LIRIK JADI "KODE" ======
const RED = new Set(["and", "but", "or", "so"]);

function toSegments(line) {
  const words = line
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

  if (!words.length) return [{ cls: "comment", text: "// ........." }];

  const fnWords = words.length >= 7 ? words.slice(0, 2) : words.slice(0, 1);
  const rest = words.slice(fnWords.length);
  const strWords = rest.slice(0, 2);
  const tail = rest.slice(2);

  const segs = [
    { cls: RED.has(words[0]) ? "fn red" : "fn", text: fnWords.join(".") },
  ];
  if (!rest.length) {
    segs.push({ cls: "punc", text: "();" });
    return segs;
  }
  segs.push(
    { cls: "punc", text: "( " },
    { cls: "str", text: `"${strWords.join("_")}"` },
    { cls: "punc", text: " )" },
  );
  if (tail.length >= 2) {
    const kn = tail.length >= 5 ? 2 : 1;
    segs.push(
      { cls: "punc", text: "{ " },
      { cls: "key", text: tail.slice(0, kn).join("_") + ": " },
      { cls: "val", text: `"${tail.slice(kn).join("_")}"` },
      { cls: "punc", text: " };" },
    );
  } else if (tail.length === 1) {
    segs.push(
      { cls: "punc", text: "{ " },
      { cls: "key", text: tail[0] },
      { cls: "punc", text: " };" },
    );
  } else {
    segs.push({ cls: "punc", text: ";" });
  }
  return segs;
}

// ====== TAMPILAN + ANIMASI NGETIK ======
const cursor = document.createElement("span");
cursor.className = "cursor";
let current = null;
let typer = 0;

function makeLine(segs) {
  const el = document.createElement("div");
  const spans = segs.map((s) => {
    const sp = document.createElement("span");
    sp.className = s.cls;
    el.appendChild(sp);
    return sp;
  });
  return {
    el,
    spans,
    segs,
    total: segs.reduce((a, s) => a + s.text.length, 0),
  };
}

function fill(line, count) {
  let left = count;
  line.segs.forEach((s, i) => {
    const k = Math.max(0, Math.min(s.text.length, left));
    line.spans[i].textContent = s.text.slice(0, k);
    left -= k;
  });
}

function typeLine(line, ms) {
  const id = ++typer;
  line.el.appendChild(cursor);
  const per = Math.max(15, Math.min(55, ms / Math.max(1, line.total)));
  let i = 0;
  const step = () => {
    if (id !== typer) return;
    i++;
    fill(line, i);
    if (i < line.total) setTimeout(step, per);
  };
  step();
}

function refreshFade() {
  while ($lines.children.length > 5) $lines.firstChild.remove();
  const els = [...$lines.children];
  els.forEach((el, i) => {
    const age = els.length - 1 - i;
    el.className = "line" + (age ? " old" + Math.min(age, 3) : "");
  });
}

function pushLine(segs, ms = 0, instant = false) {
  if (current) {
    typer++; // hentikan ketikan sebelumnya, selesaikan langsung
    fill(current, current.total);
  }
  const line = makeLine(segs);
  $lines.appendChild(line.el);
  current = line;
  refreshFade();
  if (instant) {
    fill(line, line.total);
    line.el.appendChild(cursor);
  } else {
    typeLine(line, ms);
  }
}

function resetLines() {
  typer++;
  current = null;
  $lines.innerHTML = "";
}

// ====== SINKRON LIRIK DENGAN POSISI LAGU ======
function nowMs() {
  return sync.playing
    ? sync.progress + (performance.now() - sync.at)
    : sync.progress;
}

function findIdx(t) {
  let lo = 0,
    hi = lyrics.length - 1,
    ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lyrics[mid].t <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

function showIndex(idx, forward) {
  const next = lyrics[idx + 1] ? lyrics[idx + 1].t : lyrics[idx].t + 4000;
  const ms = (next - lyrics[idx].t) * 0.7;
  if (!forward) {
    resetLines();
    for (let k = Math.max(0, idx - 2); k < idx; k++) {
      if (lyrics[k].text) pushLine(toSegments(lyrics[k].text), 0, true);
    }
  }
  pushLine(toSegments(lyrics[idx].text), ms);
}

function tick() {
  if (track && lyrics.length) {
    const idx = findIdx(nowMs() + lyricOffset);
    if (idx !== activeIdx) {
      if (idx >= 0) showIndex(idx, idx === activeIdx + 1);
      else resetLines();
      activeIdx = idx;
    }
  }
  requestAnimationFrame(tick);
}

// ====== START ======
$login.onclick = startLogin;
addEventListener("keydown", (e) => {
  if (e.key === "]") lyricOffset += 250;
  if (e.key === "[") lyricOffset -= 250;
});

(async () => {
  await handleCallback().catch(console.error);
  poll();
  requestAnimationFrame(tick);
})();
