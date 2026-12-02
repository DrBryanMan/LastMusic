import { toast } from "./utils.js";

const LS_SPOTIFY = "scrobble-deck:spotify";
const SPOTIFY_AUTH_ENDPOINT = "https://accounts.spotify.com/authorize";
const SPOTIFY_TOKEN_ENDPOINT = "https://accounts.spotify.com/api/token";
const SPOTIFY_API_BASE = "https://api.spotify.com/v1";

const SPOTIFY_SCOPES = [
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-public",
  "playlist-modify-private",
  "user-read-private",
].join(" ");

// ── Configuration State ──────────────────────────────────────────────
export const getSpotifyConfig = () => {
  try {
    const raw = localStorage.getItem(LS_SPOTIFY);
    const parsed = raw ? JSON.parse(raw) : {};
    const hasToken = Boolean(parsed.accessToken);
    return {
      clientId: parsed.clientId || "",
      accessToken: parsed.accessToken || "",
      refreshToken: parsed.refreshToken || "",
      expiresAt: Number(parsed.expiresAt) || 0,
      user: parsed.user || (hasToken ? { id: "spotify_user", name: "Користувач Spotify" } : null),
      connected: hasToken,
    };
  } catch {
    return { clientId: "", accessToken: "", refreshToken: "", expiresAt: 0, user: null, connected: false };
  }
};

export const saveSpotifyConfig = (updates = {}) => {
  const current = getSpotifyConfig();
  const next = { ...current, ...updates };
  if (updates.connected !== undefined) {
    next.connected = Boolean(updates.connected && next.accessToken);
  } else {
    next.connected = Boolean(next.accessToken);
  }
  try {
    localStorage.setItem(LS_SPOTIFY, JSON.stringify(next));
  } catch {}
  return next;
};

export const getRedirectUri = () => {
  let origin = location.origin;
  if (location.hostname === "localhost") {
    origin = origin.replace("//localhost", "//127.0.0.1");
  }
  let path = location.pathname.replace(/\/index\.html$/i, "/");
  if (!path.endsWith("/")) path += "/";
  return `${origin}${path}`;
};

// ── PKCE Cryptographic Helpers ───────────────────────────────────────
const generateRandomString = (length = 64) => {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes).map((b) => chars[b % chars.length]).join("");
};

const sha256 = async (plain) => {
  const encoder = new TextEncoder();
  const data = encoder.encode(plain);
  return crypto.subtle.digest("SHA-256", data);
};

const base64UrlEncode = (buffer) => {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
};

// ── Auth Flow ────────────────────────────────────────────────────────
export const startSpotifyAuth = async () => {
  if (location.hostname === "localhost") {
    throw new Error("Spotify блокує localhost. Будь ласка, відкрийте додаток через http://127.0.0.1:9000/");
  }
  const cfg = getSpotifyConfig();
  if (!cfg.clientId) {
    throw new Error("Вкажи Spotify Client ID у налаштуваннях");
  }

  const verifier = generateRandomString(64);
  const state = generateRandomString(32);
  const challenge = base64UrlEncode(await sha256(verifier));

  sessionStorage.setItem("spotify:verifier", verifier);
  localStorage.setItem("spotify:verifier", verifier);
  sessionStorage.setItem("spotify:state", state);
  localStorage.setItem("spotify:state", state);

  const params = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: "code",
    redirect_uri: getRedirectUri(),
    scope: SPOTIFY_SCOPES,
    code_challenge_method: "S256",
    code_challenge: challenge,
    state,
    show_dialog: "true",
  });

  location.href = `${SPOTIFY_AUTH_ENDPOINT}?${params.toString()}`;
};

export const handleSpotifyCallback = async (code, returnedState = null) => {
  const expectedState = sessionStorage.getItem("spotify:state") || localStorage.getItem("spotify:state");
  if (expectedState && returnedState !== expectedState) {
    sessionStorage.removeItem("spotify:state");
    localStorage.removeItem("spotify:state");
    throw new Error("Помилка безпеки OAuth (state не співпадає). Спробуйте авторизуватися ще раз.");
  }

  const verifier = sessionStorage.getItem("spotify:verifier") || localStorage.getItem("spotify:verifier");
  if (!verifier) {
    throw new Error("Не знайдено verifier для завершення PKCE-авторизації Spotify");
  }

  const cfg = getSpotifyConfig();
  if (!cfg.clientId) {
    throw new Error("Не знайдено Spotify Client ID");
  }

  const body = new URLSearchParams({
    client_id: cfg.clientId,
    grant_type: "authorization_code",
    code,
    redirect_uri: getRedirectUri(),
    code_verifier: verifier,
  });

  const res = await fetch(SPOTIFY_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  const data = await res.json().catch(() => null);
  if (!res.ok || data?.error) {
    throw new Error(data?.error_description || data?.error || `Помилка авторизації Spotify (${res.status})`);
  }

  sessionStorage.removeItem("spotify:verifier");
  localStorage.removeItem("spotify:verifier");
  sessionStorage.removeItem("spotify:state");
  localStorage.removeItem("spotify:state");

  const accessToken = data.access_token;
  const refreshToken = data.refresh_token || cfg.refreshToken;
  const expiresAt = Date.now() + (Number(data.expires_in) - 60) * 1000;

  // Отримуємо профіль користувача напряму з отриманим access_token
  let user = null;
  try {
    const profileRes = await fetch(`${SPOTIFY_API_BASE}/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (profileRes.ok) {
      const profile = await profileRes.json();
      user = {
        id: profile.id,
        name: profile.display_name || profile.id,
        email: profile.email || "",
        img: profile.images?.[0]?.url || null,
        url: profile.external_urls?.spotify || `https://open.spotify.com/user/${profile.id}`,
      };
    }
  } catch (err) {
    console.warn("Помилка завантаження профілю Spotify:", err);
  }

  if (!user) {
    user = {
      id: "spotify_user",
      name: "Користувач Spotify",
      url: "https://open.spotify.com",
    };
  }

  return saveSpotifyConfig({
    accessToken,
    refreshToken,
    expiresAt,
    user,
    connected: true,
  });
};

export const disconnectSpotify = () => {
  sessionStorage.removeItem("spotify:verifier");
  localStorage.removeItem("spotify:verifier");
  sessionStorage.removeItem("spotify:state");
  localStorage.removeItem("spotify:state");
  saveSpotifyConfig({
    accessToken: "",
    refreshToken: "",
    expiresAt: 0,
    user: null,
    connected: false,
  });
  toast("Spotify відключено");
};

export const getValidAccessToken = async () => {
  const cfg = getSpotifyConfig();
  if (!cfg.accessToken) return null;

  // Якщо токен ще діє
  if (Date.now() < cfg.expiresAt - 30_000) {
    return cfg.accessToken;
  }

  // Оновлюємо токен за допомогою refresh_token
  if (!cfg.refreshToken || !cfg.clientId) {
    disconnectSpotify();
    return null;
  }

  const body = new URLSearchParams({
    client_id: cfg.clientId,
    grant_type: "refresh_token",
    refresh_token: cfg.refreshToken,
  });

  const res = await fetch(SPOTIFY_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  const data = await res.json().catch(() => null);
  if (!res.ok || data?.error) {
    disconnectSpotify();
    throw new Error("Термін сесії Spotify закінчився. Будь ласка, підключіть Spotify заново.");
  }

  const nextExpires = Date.now() + (Number(data.expires_in) - 60) * 1000;
  saveSpotifyConfig({
    accessToken: data.access_token,
    ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
    expiresAt: nextExpires,
    connected: true,
  });

  return data.access_token;
};

// ── Authenticated API Fetch ──────────────────────────────────────────
export const spotifyFetch = async (endpoint, options = {}) => {
  const token = await getValidAccessToken();
  if (!token) {
    throw new Error("Spotify не авторизовано. Будь ласка, підключіть Spotify у налаштуваннях.");
  }

  const url = endpoint.startsWith("http") ? endpoint : `${SPOTIFY_API_BASE}${endpoint}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    ...(options.headers || {}),
  };

  const res = await fetch(url, { ...options, headers });

  if (res.status === 204) return null; // No Content

  const rawText = await res.text().catch(() => "");
  let data = null;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {}

  if (!res.ok) {
    const detail = data?.error?.message || (typeof data?.error === "string" ? data.error : "") || rawText.trim();
    if (res.status === 403) {
      throw new Error(
        detail
          ? `Доступ заборонено Spotify API (403): ${detail}`
          : "Доступ заборонено Spotify API (403). Перевірте розділ User Management у Spotify Developer Dashboard."
      );
    }
    throw new Error(detail || `Помилка Spotify API (${res.status})`);
  }

  return data;
};

// ── Spotify Playlists API ────────────────────────────────────────────
export const getSpotifyUserPlaylists = async () => {
  let url = "/me/playlists?limit=50";
  const all = [];

  while (url) {
    const data = await spotifyFetch(url);
    if (data?.items) {
      all.push(...data.items);
    }
    url = data?.next || null;
  }

  return all;
};

export const getSpotifyPlaylistTracks = async (playlistId) => {
  const tracks = [];
  const parseItems = (items) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const t = item?.track || item?.item;
      if (!t || t.is_local || t.type === "episode") continue;
      const artist = t.artists?.map((a) => a.name).join(", ") || "Невідомий";
      tracks.push({
        artist,
        primaryArtist: t.artists?.[0]?.name || artist,
        title: t.name || "",
        img: t.album?.images?.[0]?.url || t.album?.images?.[1]?.url || null,
        duration: t.duration_ms ? Math.round(t.duration_ms / 1000) : null,
        spotifyUri: t.uri,
        spotifyId: t.id,
        addedAt: item.added_at ? new Date(item.added_at).getTime() : Date.now(),
      });
    }
  };

  // Використовуємо стандартний ендпоінт /tracks, з резервом на /items
  let url = `/playlists/${encodeURIComponent(playlistId)}/tracks?limit=100`;
  try {
    while (url) {
      const data = await spotifyFetch(url);
      parseItems(data?.items);
      url = data?.next || null;
    }
  } catch (err) {
    if (!tracks.length) {
      let altUrl = `/playlists/${encodeURIComponent(playlistId)}/items?limit=100`;
      try {
        while (altUrl) {
          const data = await spotifyFetch(altUrl);
          parseItems(data?.items);
          altUrl = data?.next || null;
        }
      } catch {
        throw err;
      }
    } else {
      throw err;
    }
  }

  return tracks;
};

export const createSpotifyPlaylist = async (name, description = "", isPublic = false) => {
  const payload = JSON.stringify({
    name,
    description,
    public: isPublic,
  });

  try {
    return await spotifyFetch("/me/playlists", {
      method: "POST",
      body: payload,
    });
  } catch (err) {
    const cfg = getSpotifyConfig();
    if (cfg.user?.id && cfg.user.id !== "spotify_user") {
      return spotifyFetch(`/users/${encodeURIComponent(cfg.user.id)}/playlists`, {
        method: "POST",
        body: payload,
      });
    }
    throw err;
  }
};

export const updateSpotifyPlaylistDetails = async (playlistId, { name, description }) => {
  return spotifyFetch(`/playlists/${encodeURIComponent(playlistId)}`, {
    method: "PUT",
    body: JSON.stringify({
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
    }),
  });
};

export const addTracksToSpotifyPlaylist = async (playlistId, uris = []) => {
  if (!uris.length) return;
  // Spotify дозволяє до 100 треків за один запит
  for (let i = 0; i < uris.length; i += 100) {
    const batch = uris.slice(i, i + 100);
    await spotifyFetch(`/playlists/${encodeURIComponent(playlistId)}/tracks`, {
      method: "POST",
      body: JSON.stringify({ uris: batch }),
    });
  }
};

export const removeTracksFromSpotifyPlaylist = async (playlistId, uris = []) => {
  if (!uris.length) return null;
  let lastRes = null;
  for (let i = 0; i < uris.length; i += 100) {
    const batch = uris.slice(i, i + 100);
    lastRes = await spotifyFetch(`/playlists/${encodeURIComponent(playlistId)}/tracks`, {
      method: "DELETE",
      body: JSON.stringify({
        tracks: batch.map((uri) => ({ uri })),
      }),
    });
  }
  return lastRes;
};

export const removeTrackAtPositionFromSpotifyPlaylist = async (playlistId, uri, position, snapshotId) => {
  if (!uri || position == null || position < 0) return null;
  return spotifyFetch(`/playlists/${encodeURIComponent(playlistId)}/tracks`, {
    method: "DELETE",
    body: JSON.stringify({
      tracks: [{ uri, positions: [position] }],
      ...(snapshotId ? { snapshot_id: snapshotId } : {}),
    }),
  });
};

export const replaceSpotifyPlaylistTracks = async (playlistId, uris = []) => {
  // Перші 100 замінюють весь список
  const firstBatch = uris.slice(0, 100);
  await spotifyFetch(`/playlists/${encodeURIComponent(playlistId)}/tracks`, {
    method: "PUT",
    body: JSON.stringify({ uris: firstBatch }),
  });

  // Якщо треків більше 100, додаємо решту
  if (uris.length > 100) {
    await addTracksToSpotifyPlaylist(playlistId, uris.slice(100));
  }
};

// Пошук URI треку в Spotify за виконавцем та назвою (для треків з Last.fm або YouTube)
export const searchSpotifyTrack = async (artist, title) => {
  if (!artist || !title) return null;
  try {
    // 1. Точний пошук за полями
    const cleanArtist = artist.replace(/[()[\]{}]/g, "").trim();
    const cleanTitle = title.replace(/[()[\]{}]/g, "").trim();
    const q = `track:${cleanTitle} artist:${cleanArtist}`;
    let data = await spotifyFetch(`/search?q=${encodeURIComponent(q)}&type=track&limit=1`);
    let item = data?.tracks?.items?.[0];

    // 2. Вільний текстовий пошук у разі невдачі
    if (!item) {
      const fallbackQ = `${cleanArtist} ${cleanTitle}`;
      data = await spotifyFetch(`/search?q=${encodeURIComponent(fallbackQ)}&type=track&limit=1`);
      item = data?.tracks?.items?.[0];
    }

    if (item) {
      return {
        spotifyUri: item.uri,
        spotifyId: item.id,
        img: item.album?.images?.[0]?.url || null,
        duration: item.duration_ms ? Math.round(item.duration_ms / 1000) : null,
      };
    }
  } catch {}
  return null;
};

// Отримання окремого плейлиста за ID
export const getSpotifyPlaylist = async (playlistId) => {
  return spotifyFetch(`/playlists/${encodeURIComponent(playlistId)}`);
};

// Пошук плейлистів у каталозі Spotify за назвою
export const searchSpotifyPlaylists = async (query, limit = 20) => {
  if (!query?.trim()) return [];
  const data = await spotifyFetch(`/search?q=${encodeURIComponent(query.trim())}&type=playlist&limit=${limit}`);
  return data?.playlists?.items?.filter(Boolean) || [];
};

// Витягнення ID плейлиста з посилання, URI або прямого ідентифікатора
export const extractSpotifyPlaylistId = (input = "") => {
  if (!input || typeof input !== "string") return null;
  const str = input.trim();
  const urlMatch = str.match(/spotify\.com\/(?:embed\/)?playlist\/([a-zA-Z0-9]+)/i);
  if (urlMatch) return urlMatch[1];
  const uriMatch = str.match(/spotify:playlist:([a-zA-Z0-9]+)/i);
  if (uriMatch) return uriMatch[1];
  if (/^[a-zA-Z0-9]{22}$/.test(str)) return str;
  return null;
};
