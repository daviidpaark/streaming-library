// Streaming Library: a browsable mobile copy of the Random Library and Release List apps for Spotify
// (Spicetify), Tidal (TidaLuna), Apple Music or Deezer, built from snapshots pushed to it. One container serves one service.
// PORT is read-only and safe to publish; SYNC_PORT also accepts pushes and stays on the LAN.
const crypto = require("node:crypto");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { version: APP_VERSION } = require("./package.json");
const { createBadges } = require("./badges.js");

const PORT = Number(process.env.PORT) || 8080;
const SYNC_PORT = Number(process.env.SYNC_PORT) || 8081;
const DATA_DIR = process.env.DATA_DIR || "/data";
// The service whose library this container holds. Entries carry "<provider>:album:<id>" style URIs.
// Upcoming releases are Spotify pre-saves on Spotify and ordinary not-yet-out albums on Tidal.
const PROVIDERS = {
  spotify: { label: "Spotify", origin: "https://xpui.app.spotify.com", preRelease: "spotify:prerelease:" },
  tidal: { label: "Tidal", origin: "https://desktop.tidal.com", preRelease: "tidal:album:" },
  apple: { label: "Apple Music", origin: "https://music.apple.com", preRelease: "apple:album:", accent: "#fa233b" },
  deezer: { label: "Deezer", origin: "https://www.deezer.com", preRelease: "deezer:album:", accent: "#a238ff" },
};
const PROVIDER = PROVIDERS[process.env.PROVIDER] ? process.env.PROVIDER : "spotify";
const STOREFRONT = /^[a-z]{2}$/i.test(process.env.STOREFRONT || "") ? process.env.STOREFRONT.toLowerCase() : "us";
const { label: PROVIDER_LABEL, preRelease: PRE_RELEASE_PREFIX } = PROVIDERS[PROVIDER];
const ALBUM_PREFIX = `${PROVIDER}:album:`;
const ARTIST_PREFIX = `${PROVIDER}:artist:`;
const OTHER_PROVIDERS = Object.keys(PROVIDERS).filter((p) => p !== PROVIDER);
// Only the service's desktop client may push from a browser context, so a web page opened on a
// LAN device cannot overwrite the snapshots. Pushes from the TidaLuna plugins run in Node and send no Origin.
const SYNC_ORIGIN = process.env.SYNC_ORIGIN || PROVIDERS[PROVIDER].origin;
const PUBLIC_DIR = path.join(__dirname, "public");
const LIBRARY_FILE = path.join(DATA_DIR, "library.json");
const RELEASES_FILE = path.join(DATA_DIR, "releases.json");
// Artists hidden from Discover, shared by every service's container when they mount one SHARED_DIR
const SHARED_DIR = process.env.SHARED_DIR || DATA_DIR;
const HIDDEN_FILE = path.join(SHARED_DIR, "hidden-artists.json");
const MAX_HIDDEN = 5000;
const MAX_HIDDEN_RELEASES = 200;
const ANY_ARTIST_URI = new RegExp(`^(${Object.keys(PROVIDERS).join("|")}):artist:[^\\s:]+$`);
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_PAGE_SIZE = 200;
const MAX_EVENT_CLIENTS = 200;
const EVENT_PING_MS = 25000;
const MAX_ORDER_CACHE = 32;
const EP_MIN_TRACKS = 4;
const RELEASE_TYPES = ["album", "ep", "single"];
// Release List's feed grouping and order-within-group settings; the first entry is the default
const GROUP_MODES = ["date", "date_type", "type"];
const GROUP_ORDERS = ["artist", "album-group", "time"];
// Release List's default filter range in days (0 is All Time) and release date sorting
const DEFAULT_RANGES = [30, 7, 14, 60, 90, 0];
const SORT_ORDERS = ["newest", "oldest"];

function oneOf(value, allowed) {
  return allowed.includes(value) ? value : allowed[0];
}

const STATIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
  "/icon-180.png": ["icon-180.png", "image/png"],
  "/icon-192.png": ["icon-192.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
};

// The Spicetify apps push from Spotify's own origin, so the sync port answers CORS preflights
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": SYNC_ORIGIN,
  Vary: "Origin",
  "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Private-Network": "true",
};

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

// ---------------------------------------------------------------------------
// Title and search normalization (kept identical to Random Library)
// ---------------------------------------------------------------------------
function normalizeAlbumTitle(title) {
  if (!title) return "";
  return String(title)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['"’“”`]/g, "")
    .replace(/\s*[\(\[\{][^\)\]\}]*(deluxe|expanded|anniversary|remaster|special|bonus|clean|explicit|edition|re-?issue|reissue|mono|stereo|version|cut|box set|collector|live)[^\)\]\}]*[\)\]\}]/gi, "")
    .replace(/\s*-\s*.*(deluxe|expanded|anniversary|remaster|special|bonus|clean|explicit|edition|re-?issue|reissue|mono|stereo|version|cut|box set|collector).*/gi, "")
    .replace(/\s*[\(\[\{]\d{4}[\)\]\}]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function getEditionInfo(name) {
  const lower = String(name || "").toLowerCase();
  const isDeluxe = /deluxe|director'?s cut|expanded|complete|special edition|bonus/.test(lower);
  const isRemaster = /remaster|anniversary|re-?issue|mix/.test(lower);
  return { isDeluxe, isRemaster };
}

function normalizeSearch(text) {
  return String(text || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\$/g, "s").trim();
}

function compactSearch(normalized) {
  return normalized.replace(/[^\p{L}\p{N}]/gu, "");
}

function createMatcher(rawQuery) {
  const query = normalizeSearch(rawQuery);
  if (!query) return null;
  const compact = compactSearch(query);
  return (item) => item._search.includes(query) || (compact !== "" && item._compact.includes(compact));
}

// ---------------------------------------------------------------------------
// Snapshot storage and derived indexes
// Index fields (prefixed with _) are added to the snapshot objects after they are written
// to disk, and are never serialized: responses pick their fields explicitly.
// ---------------------------------------------------------------------------
const ALBUM_FIELDS = ["uri", "name", "artist", "artistUri", "imageUrl", "type", "releaseDate", "trackCount"];

let library = { syncedAt: null, albums: [], artists: [], groupColors: null };
let releases = { syncedAt: null, items: [], settings: {}, sync: emptyReleaseSync() };
let index = null;
let hidden = { mtimeMs: -1, artists: [] };
const orderCache = new Map();
// Pages hear about a new badge index the same way they hear about a push
const badges = createBadges(undefined, { onUpdate: () => broadcast("event: sync\ndata: badges") });

function text(value) {
  return typeof value === "string" ? value : "";
}

// Entries can carry spotify:image: URIs, which only resolve inside the desktop client.
// Anything that is not an https address is dropped.
function imageUrl(value) {
  const url = text(value);
  if (url.startsWith("spotify:image:")) return "https://i.scdn.co/image/" + url.slice(14);
  return url.startsWith("https://") ? url : "";
}

function cleanAlbums(input) {
  if (!Array.isArray(input)) return [];
  const albums = [];
  for (const entry of input) {
    if (!entry || !text(entry.uri).startsWith(ALBUM_PREFIX)) continue;
    const trackCount = Number(entry.trackCount) || 0;
    let type = RELEASE_TYPES.includes(entry.type) ? entry.type : "album";
    if (type === "single" && trackCount >= EP_MIN_TRACKS) type = "ep";
    albums.push({
      uri: entry.uri,
      name: text(entry.name),
      artist: text(entry.artist),
      artistNames: Array.isArray(entry.artistNames) ? entry.artistNames.filter((n) => typeof n === "string") : [],
      artistUri: text(entry.artistUri),
      imageUrl: imageUrl(entry.imageUrl),
      type,
      releaseDate: text(entry.releaseDate) || text(entry.year),
      trackCount,
      ...(entry.explicit === true ? { explicit: true } : {}),
    });
  }
  return albums;
}

// Release List's own sync state, kept so another device can load the catalog without syncing again:
// release counts per artist, upcoming (pre-save) releases and when those were last checked
function emptyReleaseSync() {
  return { artistTotals: {}, preReleases: [], preReleaseCheckedAt: 0 };
}

function cleanReleaseSync(input) {
  const sync = emptyReleaseSync();
  if (!input || typeof input !== "object") return sync;
  if (input.artistTotals && typeof input.artistTotals === "object") {
    for (const [uri, total] of Object.entries(input.artistTotals)) {
      if (uri.startsWith(ARTIST_PREFIX) && Number.isInteger(total) && total >= 0) sync.artistTotals[uri] = total;
    }
  }
  if (Array.isArray(input.preReleases)) {
    sync.preReleases = input.preReleases
      .filter((entry) => entry && text(entry.uri).startsWith(PRE_RELEASE_PREFIX))
      .map((entry) => ({
        uri: entry.uri,
        name: text(entry.name),
        artist: text(entry.artist),
        artistUri: text(entry.artistUri),
        imageUrl: imageUrl(entry.imageUrl),
        type: RELEASE_TYPES.includes(entry.type) ? entry.type : "album",
        releaseDate: text(entry.releaseDate),
        trackCount: Number(entry.trackCount) || 0,
        ...(entry.explicit === true ? { explicit: true } : {}),
      }));
  }
  const checkedAt = Number(input.preReleaseCheckedAt);
  if (checkedAt > 0) sync.preReleaseCheckedAt = checkedAt;
  return sync;
}

function cleanArtists(input) {
  if (!Array.isArray(input)) return [];
  return input
    .filter((entry) => entry && text(entry.uri).startsWith(ARTIST_PREFIX))
    .map((entry) => ({ uri: entry.uri, name: text(entry.name), imageUrl: imageUrl(entry.imageUrl) }));
}

function cleanTypes(input) {
  const types = Array.isArray(input) ? RELEASE_TYPES.filter((type) => input.includes(type)) : [];
  return types.length ? types : [...RELEASE_TYPES];
}

function cleanColors(input) {
  if (!input || typeof input !== "object") return null;
  const colors = {};
  for (const type of RELEASE_TYPES) {
    if (/^#[0-9a-f]{6}$/i.test(input[type])) colors[type] = input[type];
  }
  return colors;
}

// Release dates can be a bare year or year-month; like Release List, a missing month or day
// counts as the first, so "2018" and "2018-01-01" are the same day ("" when there is no date)
function normalizeDay(dateStr) {
  const [year, month, day] = dateStr.split("T")[0].split("-").map(Number);
  if (!(year > 0)) return "";
  const pad = (value) => String(value > 0 ? value : 1).padStart(2, "0");
  return `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}`;
}

function withSearch(item, searchText) {
  item._search = normalizeSearch(searchText);
  item._compact = compactSearch(item._search);
  return item;
}

// Both Spotify and Tidal list identical releases under multiple IDs (such as clean/explicit or
// audio-format editions); identical copies count as one, preferring the saved copy, then explicit.
function makeArtistKeyOf() {
  const cache = new Map();
  return (name) => {
    let key = cache.get(name);
    if (key === undefined) {
      key = normalizeAlbumTitle(name);
      cache.set(name, key);
    }
    return key;
  };
}

function dropDuplicateReleases(list, savedUris, artistKeyOf) {
  const copies = new Map();
  for (const item of list) {
    const key = `${item.name.toLowerCase().trim()}|${item.trackCount}|${artistKeyOf(item.artist)}`;
    const other = copies.get(key);
    const better =
      other === undefined ||
      (savedUris.has(item.uri) && !savedUris.has(other.uri)) ||
      (!savedUris.has(other.uri) && item.explicit && !other.explicit);
    if (better) copies.set(key, item);
  }
  return [...copies.values()];
}

function dedupeReleases(items, sync) {
  const savedUris = new Set(library.albums.map((a) => a.uri));
  const artistKeyOf = makeArtistKeyOf();
  const dedupedItems = dropDuplicateReleases(items, savedUris, artistKeyOf);
  const dedupedPre = dropDuplicateReleases(sync.preReleases, savedUris, artistKeyOf);
  const dropped = items.length - dedupedItems.length + (sync.preReleases.length - dedupedPre.length);
  return { items: dedupedItems, sync: { ...sync, preReleases: dedupedPre }, dropped };
}

// A release as the hidden-artist list records it, the same on every service: title without edition words and track count
function releaseKey(name, trackCount) {
  return `${normalizeAlbumTitle(name) || String(name || "").toLowerCase().trim()}|${Number(trackCount) || 0}`;
}

function cleanHidden(input) {
  const list = Array.isArray(input?.artists) ? input.artists : [];
  const seen = new Set();
  const artists = [];
  for (const entry of list) {
    if (!entry || !ANY_ARTIST_URI.test(text(entry.uri)) || seen.has(entry.uri)) continue;
    seen.add(entry.uri);
    const releases = Array.isArray(entry.releases) ? [...new Set(entry.releases.filter((key) => typeof key === "string" && key.includes("|")))] : [];
    artists.push({ uri: entry.uri, name: text(entry.name), releases: releases.slice(0, MAX_HIDDEN_RELEASES), hiddenAt: Number(entry.hiddenAt) || 0 });
    if (artists.length >= MAX_HIDDEN) break;
  }
  return artists;
}

// Another service's container may have changed the shared file, so it is checked (one stat) whenever it is used
function refreshHidden() {
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(HIDDEN_FILE).mtimeMs;
  } catch {}
  if (mtimeMs === hidden.mtimeMs) return false;
  hidden = { mtimeMs, artists: mtimeMs ? cleanHidden(readSnapshot(HIDDEN_FILE)) : [] };
  if (index) {
    index.discover = null;
    index.hiddenKeys = null;
    orderCache.clear();
  }
  return true;
}

// Discover groups releases by artist URI, or by name when a snapshot has none
const discoverArtistKey = (release) => release.artistUri || "name:" + release._artistKey;

// This service's artists that are hidden: its own by URI, another service's by the same name and at least one shared release
function hiddenArtistKeys() {
  refreshHidden();
  if (index.hiddenKeys) return index.hiddenKeys;
  const keys = new Set();
  const foreign = new Map();
  for (const artist of hidden.artists) {
    if (artist.uri.startsWith(ARTIST_PREFIX)) {
      keys.add(artist.uri);
      continue;
    }
    const name = normalizeAlbumTitle(artist.name);
    if (!name || artist.releases.length === 0) continue;
    if (!foreign.has(name)) foreign.set(name, []);
    foreign.get(name).push(new Set(artist.releases));
  }
  if (foreign.size) {
    for (const [key, items] of index.byArtist) {
      const candidates = foreign.get(items[0]._artistKey);
      if (!candidates) continue;
      const own = new Set(items.map((item) => releaseKey(item.name, item.trackCount)));
      if (candidates.some((releases) => [...releases].some((release) => own.has(release)))) keys.add(key);
    }
  }
  index.hiddenKeys = keys;
  return keys;
}

function releaseYears(list) {
  const years = new Set();
  for (const item of list) {
    const year = Number(item._day.slice(0, 4));
    if (year > 0) years.add(year);
  }
  return [...years].sort((a, b) => b - a);
}

// The page works out range boundaries in the viewer's time zone and sends them as days
function dayRange(params) {
  const from = DAY_PATTERN.test(params.get("from") || "") ? params.get("from") : "";
  const to = DAY_PATTERN.test(params.get("to") || "") ? params.get("to") : "";
  return { from, to, key: `${from}~${to}`, test: (item) => (!from || item._day >= from) && (!to || (item._day !== "" && item._day <= to)) };
}

function rebuildIndex() {
  orderCache.clear();
  pullCache.clear();

  const savedUris = new Set();
  const savedNames = new Set(); // "artist:normalized title", matches any edition
  const savedExactNames = new Set(); // "artist:exact title"
  const albums = library.albums.map((a) => {
    const album = withSearch(a, `${a.name} ${a.artist}`);
    album._day = normalizeDay(a.releaseDate);
    return album;
  });
  for (const a of albums) {
    savedUris.add(a.uri);
    const normTitle = normalizeAlbumTitle(a.name);
    const artistKeys = [...new Set([a.artist, ...a.artistNames])].map(normalizeAlbumTitle).filter(Boolean);
    for (const key of artistKeys) {
      if (normTitle) savedNames.add(`${key}:${normTitle}`);
      if (a.name) savedExactNames.add(`${key}:${a.name.toLowerCase().trim()}`);
    }
  }

  const artists = library.artists.map((a) => withSearch(a, a.name));

  // Artist lookups fall back to the name for snapshots that carry no artist URI
  const byArtist = new Map();
  const addByArtist = (key, item) => {
    if (!key) return;
    const list = byArtist.get(key);
    if (list) list.push(item);
    else byArtist.set(key, [item]);
  };
  const artistKeyOf = makeArtistKeyOf();

  const items = releases.items.map((r) => {
    const item = withSearch(r, `${r.name} ${r.artist}`);
    item._day = normalizeDay(r.releaseDate);
    item._artistKey = artistKeyOf(r.artist);
    item._savedKey = `${item._artistKey}:${normalizeAlbumTitle(r.name) || r.name.toLowerCase().trim()}`;
    addByArtist(r.artistUri || "name:" + item._artistKey, item);
    return item;
  });

  const preReleases = releases.sync.preReleases
    .map((r) => withSearch({ ...r, _day: normalizeDay(r.releaseDate) }, `${r.name} ${r.artist}`))
    .sort((a, b) => (a._day || "9999").localeCompare(b._day || "9999"));

  index = {
    albums, artists, items, preReleases, byArtist, savedUris, savedNames, savedExactNames, artistKeyOf,
    albumYears: releaseYears(albums), releaseYears: releaseYears(items), discover: null, hiddenKeys: null,
  };
  badges.setLibraryAlbums(library.albums, PROVIDER_LABEL);
}

// Discover pool: catalog releases flagged by whether any edition is saved, editions of one title grouped
function getDiscover() {
  if (index.discover) return index.discover;
  const groups = new Map();
  for (const item of index.items) {
    if (!item.name) continue;
    const group = groups.get(item._savedKey);
    if (group) group.push(item);
    else groups.set(item._savedKey, [item]);
  }

  const pool = [];
  for (const [savedKey, editions] of groups) {
    const isSaved = index.savedNames.has(savedKey) || editions.some((e) => index.savedUris.has(e.uri));
    if (editions.length === 1) {
      pool.push({ ...editions[0], isSaved });
      continue;
    }
    // Same preference as the artist view: deluxe, then remaster, then newest
    const ranked = editions
      .map((release) => ({ release, info: getEditionInfo(release.name) }))
      .sort((a, b) => {
        if (a.info.isDeluxe !== b.info.isDeluxe) return a.info.isDeluxe ? -1 : 1;
        if (a.info.isRemaster !== b.info.isRemaster) return a.info.isRemaster ? -1 : 1;
        return b.release.releaseDate.localeCompare(a.release.releaseDate);
      });
    pool.push({
      ...ranked[0].release,
      type: editions.some((e) => e.type === "album") ? "album" : ranked[0].release.type,
      isSaved,
      editions: ranked.map(({ release }) => ({
        uri: release.uri, name: release.name, releaseDate: release.releaseDate, trackCount: release.trackCount, isSaved: index.savedUris.has(release.uri),
      })),
    });
  }
  index.discover = pool;
  return pool;
}

// Artist discography with editions of one title merged; the saved edition wins, otherwise
// deluxe, then remaster, then newest
function getDiscography(artist) {
  const artistKey = index.artistKeyOf(artist.name);
  const source = new Map();
  for (const item of index.byArtist.get(artist.uri) || []) source.set(item.uri, item);
  for (const item of index.byArtist.get("name:" + artistKey) || []) source.set(item.uri, item);
  for (const album of index.albums) {
    if (album.artistUri === artist.uri && !source.has(album.uri)) source.set(album.uri, album);
  }

  const groups = new Map();
  for (const album of source.values()) {
    const key = normalizeAlbumTitle(album.name) || album.name.toLowerCase().trim();
    const info = getEditionInfo(album.name);
    const edition = {
      uri: album.uri,
      name: album.name,
      imageUrl: album.imageUrl,
      releaseDate: album.releaseDate,
      trackCount: album.trackCount,
      isDeluxe: info.isDeluxe,
      isRemaster: info.isRemaster,
      isSaved: index.savedUris.has(album.uri) || index.savedExactNames.has(`${artistKey}:${album.name.toLowerCase().trim()}`),
    };
    const group = groups.get(key);
    if (!group) groups.set(key, { album, type: album.type, editions: [edition] });
    else {
      group.editions.push(edition);
      if (album.type === "album") group.type = "album";
    }
  }

  const discography = [];
  for (const { album, type, editions } of groups.values()) {
    const savedEdition = editions.find((e) => e.isSaved);
    const selected =
      savedEdition ||
      [...editions].sort((a, b) => {
        if (a.isDeluxe !== b.isDeluxe) return a.isDeluxe ? -1 : 1;
        if (a.isRemaster !== b.isRemaster) return a.isRemaster ? -1 : 1;
        return b.releaseDate.localeCompare(a.releaseDate);
      })[0];
    const hasEditions = editions.length > 1;
    const savedIsDeluxe = savedEdition && (savedEdition.isDeluxe || savedEdition.isRemaster);
    discography.push(
      withSearch(
        {
          ...album,
          uri: selected.uri,
          name: selected.name,
          imageUrl: selected.imageUrl || album.imageUrl,
          type,
          isSaved: Boolean(savedEdition),
          hasUpgradeAvailable:
            hasEditions && Boolean(savedEdition) && !savedIsDeluxe && editions.some((e) => e.isDeluxe || e.isRemaster),
          editions: hasEditions ? editions.map((e) => ({ uri: e.uri, name: e.name, releaseDate: e.releaseDate, trackCount: e.trackCount, isSaved: e.isSaved })) : undefined,
        },
        selected.name
      )
    );
  }
  return discography.sort((a, b) => b.releaseDate.localeCompare(a.releaseDate));
}

// ---------------------------------------------------------------------------
// Ordering, shuffling and paging
// ---------------------------------------------------------------------------
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(list, seed) {
  const random = seededRandom(seed);
  const shuffled = [...list];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

// Shuffle that gives every artist equal weight: each artist's Nth album, EP and single
// land in round N, so a large discography does not crowd the top of the grid
function shuffleByArtist(list, seed) {
  const nextRound = new Map();
  const keyed = shuffle(list, seed).map((release) => {
    const key = `${release.artistUri || release.artist}|${release.type}`;
    const round = nextRound.get(key) || 0;
    nextRound.set(key, round + 1);
    return { release, round };
  });
  keyed.sort((a, b) => a.round - b.round);
  return keyed.map((k) => k.release);
}

function sortList(list, sort) {
  const sorted = [...list];
  if (sort === "date-desc" || sort === "date-asc") {
    // Undated entries go last in both directions
    const dir = sort === "date-desc" ? -1 : 1;
    sorted.sort((a, b) => {
      if (!a.releaseDate) return b.releaseDate ? 1 : 0;
      if (!b.releaseDate) return -1;
      return dir * a.releaseDate.localeCompare(b.releaseDate);
    });
  } else if (sort === "name-asc") sorted.sort((a, b) => a.name.localeCompare(b.name));
  else if (sort === "name-desc") sorted.sort((a, b) => b.name.localeCompare(a.name));
  else if (sort === "artist-asc") sorted.sort((a, b) => a.artist.localeCompare(b.artist));
  else if (sort === "artist-desc") sorted.sort((a, b) => b.artist.localeCompare(a.artist));
  return sorted;
}

// Orderings are cached so paging through one view does not re-sort the whole list
function cachedOrder(key, build) {
  let ordered = orderCache.get(key);
  if (ordered) {
    orderCache.delete(key);
    orderCache.set(key, ordered);
    return ordered;
  }
  ordered = build();
  if (orderCache.size >= MAX_ORDER_CACHE) orderCache.delete(orderCache.keys().next().value);
  orderCache.set(key, ordered);
  return ordered;
}

function orderedList(name, list, params, shuffler = shuffle) {
  const sort = params.get("sort") || "shuffle";
  if (sort === "shuffle") {
    const seed = Number(params.get("seed")) || 1;
    return cachedOrder(`${name}:shuffle:${seed}`, () => shuffler(list, seed));
  }
  return cachedOrder(`${name}:${sort}`, () => sortList(list, sort));
}

function publicAlbum(item, isSaved) {
  const album = {};
  for (const field of ALBUM_FIELDS) album[field] = item[field];
  if (isSaved) album.isSaved = true;
  if (item.editions) album.editions = item.editions;
  if (item.hasUpgradeAvailable) album.hasUpgradeAvailable = true;
  return album;
}

function publicArtist(artist) {
  return { uri: artist.uri, name: artist.name, imageUrl: artist.imageUrl };
}

// Pages that show library badges ask for them with badges=1
function page(list, params, map) {
  const offset = Math.max(0, Number(params.get("offset")) || 0);
  const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(params.get("limit")) || 60));
  const withBadges = params.get("badges") === "1" && badges.enabled;
  const mapItem = withBadges
    ? (item) => {
        const result = map(item);
        const found = badges.forAlbum(item);
        if (found) result.badges = found;
        return result;
      }
    : map;
  return { total: list.length, items: list.slice(offset, offset + limit).map(mapItem) };
}

function typeSet(params) {
  const requested = (params.get("types") || "").split(",").filter((t) => RELEASE_TYPES.includes(t));
  return new Set(requested.length ? requested : RELEASE_TYPES);
}

function countTypes(list) {
  const counts = {};
  for (const item of list) counts[item.type] = (counts[item.type] || 0) + 1;
  return counts;
}

const showsHidden = (params) => params.get("hidden") === "1";

// Discover releases for the request inside the date range: unsaved only, or the full catalog with saved=1.
// Hidden artists are left out unless hidden=1; `hidden` holds theirs either way, for the count.
function discoverPool(params) {
  const withSaved = params.get("saved") === "1";
  const withHidden = showsHidden(params);
  const range = dayRange(params);
  const hiddenKeys = hiddenArtistKeys();
  const ranged = cachedOrder(`discover-ranged:${range.key}`, () => getDiscover().filter(range.test));
  const hidden = cachedOrder(`discover-hidden:${range.key}`, () => ranged.filter((r) => hiddenKeys.has(discoverArtistKey(r))));
  const visible = withHidden ? ranged : cachedOrder(`discover-visible:${range.key}`, () => ranged.filter((r) => !hiddenKeys.has(discoverArtistKey(r))));
  const key = `${withHidden ? "with" : "without"}-hidden:${range.key}`;
  return { withSaved, withHidden, range, key, visible, hidden, pool: withSaved ? visible : cachedOrder(`discover-unsaved:${key}`, () => visible.filter((r) => !r.isSaved)) };
}

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

// ---------------------------------------------------------------------------
// Query endpoints
// ---------------------------------------------------------------------------
const QUERIES = {
  "/api/meta": () => ({
    version: APP_VERSION,
    provider: PROVIDER,
    library: { syncedAt: library.syncedAt, albums: index.albums.length, artists: index.artists.length, groupColors: library.groupColors, years: index.albumYears },
    releases: { syncedAt: releases.syncedAt, count: index.items.length, settings: releases.settings, years: index.releaseYears },
    hidden: { changedAt: (refreshHidden(), hidden.mtimeMs), count: hidden.artists.length },
    badges: badges.status(),
  }),

  "/api/albums": (params) => {
    const range = dayRange(params);
    let list = orderedList("albums", index.albums, params);
    const matcher = createMatcher(params.get("q"));
    if (matcher || range.key !== "~") list = list.filter((a) => range.test(a) && (!matcher || matcher(a)));
    return page(list, params, (a) => publicAlbum(a, true));
  },

  "/api/artists": (params) => {
    const sort = params.get("sort") === "name-desc" ? "name-desc" : params.get("sort") === "name-asc" ? "name-asc" : "shuffle";
    const sortParams = new URLSearchParams({ sort, seed: params.get("seed") || "1" });
    let list = orderedList("artists", index.artists, sortParams);
    const matcher = createMatcher(params.get("q"));
    if (matcher) list = list.filter(matcher);
    return page(list, params, publicArtist);
  },

  "/api/artist": (params) => {
    const uri = params.get("uri") || "";
    const artist = index.artists.find((a) => a.uri === uri);
    if (!artist) return null;
    const discography = cachedOrder(`artist:${uri}`, () => getDiscography(artist));

    const counts = { all: discography.length, saved: 0, has_editions: 0, ...countTypes(discography) };
    for (const a of discography) {
      if (a.isSaved) counts.saved++;
      if (a.editions) counts.has_editions++;
    }

    const filter = params.get("filter") || "all";
    let list = discography;
    if (filter === "saved") list = list.filter((a) => a.isSaved);
    else if (filter === "has_editions") list = list.filter((a) => a.editions);
    else if (filter !== "all") list = list.filter((a) => a.type === filter);
    const matcher = createMatcher(params.get("q"));
    if (matcher) list = list.filter(matcher);

    return { artist: publicArtist(artist), counts, ...page(list, params, (a) => publicAlbum(a, a.isSaved)) };
  },

  "/api/discover": (params) => {
    const types = typeSet(params);
    const { withSaved, key: poolKey, visible, hidden, pool } = discoverPool(params);
    const key = `${withSaved ? "all" : "unsaved"}:${[...types].sort().join(",")}:${poolKey}`;
    const filtered = cachedOrder(`discover-types:${key}`, () => pool.filter((r) => types.has(r.type)));
    let list = orderedList(`discover:${key}`, filtered, params, shuffleByArtist);
    const matcher = createMatcher(params.get("q"));
    if (matcher) list = list.filter(matcher);
    const counts = countTypes(pool);
    counts.saved = visible.filter((r) => r.isSaved && types.has(r.type)).length;
    counts.hidden = hidden.filter((r) => types.has(r.type) && (withSaved || !r.isSaved)).length;
    return { counts, ...page(list, params, (r) => publicAlbum(r, r.isSaved)) };
  },

  "/api/releases": (params) => {
    const newestFirst = params.get("sort") !== "oldest";
    // Grouping and order default to the Release List settings that were synced
    const group = oneOf(params.get("group") || releases.settings.groupBy, GROUP_MODES);
    const order = oneOf(params.get("order") || releases.settings.releasesOrder, GROUP_ORDERS);
    const ordered = cachedOrder(`releases:${newestFirst}:${group}:${order}`, () => {
      const byDate = (a, b) => (newestFirst ? -1 : 1) * a._day.localeCompare(b._day);
      const byType = (a, b) => RELEASE_TYPES.indexOf(a.type) - RELEASE_TYPES.indexOf(b.type);
      const byArtist = (a, b) => a.artist.localeCompare(b.artist);
      // Albums come first, then EPs and singles. Release List only applies the order-within-a-day setting to the plain
      // day timeline; the type groupings keep the order of the synced catalog (the sort is stable)
      const within = order === "time" ? [] : [byArtist];
      const chain = group === "type" ? [byType, byDate] : group === "date_type" ? [byDate, byType] : [byDate, byType, ...within];
      return [...index.items].sort((a, b) => {
        for (const compare of chain) {
          const diff = compare(a, b);
          if (diff) return diff;
        }
        return 0;
      });
    });

    const types = typeSet(params);
    const onlySaved = params.get("saved") === "1";
    // The page works out range boundaries in the viewer's time zone and sends them as days
    const from = params.get("from") || "";
    const to = params.get("to") || "";
    const matcher = createMatcher(params.get("q"));

    const inRange = (r) => (!from || r._day >= from) && (!to || (r._day !== "" && r._day <= to));
    const hiddenKeys = hiddenArtistKeys();
    const isHidden = (r) => hiddenKeys.has(discoverArtistKey(r));
    const withHidden = showsHidden(params);
    const searched = ordered.filter((r) => (!onlySaved || index.savedUris.has(r.uri)) && (!matcher || matcher(r)));
    const matching = withHidden || hiddenKeys.size === 0 ? searched : searched.filter((r) => !isHidden(r));
    const ranged = matching.filter(inRange);
    const list = ranged.filter((r) => types.has(r.type));

    const result = page(list, params, (r) => ({ ...publicAlbum(r, index.savedUris.has(r.uri)), day: r._day }));
    // Day and type totals for the headings of the days on this page
    const wanted = new Set(result.items.map((r) => r.day));
    result.group = group;
    result.typeCounts = countTypes(list);
    // What the type toggles show, and for an empty range how many releases lie outside it and how recent they are
    result.counts = countTypes(ranged);
    if (hiddenKeys.size) result.counts.hidden = searched.filter((r) => isHidden(r) && inRange(r) && types.has(r.type)).length;
    if (list.length === 0) {
      const beyond = matching.filter((r) => types.has(r.type));
      result.beyond = { total: beyond.length, newest: beyond.reduce((max, r) => (r._day > max ? r._day : max), "") };
    }
    result.dayCounts = {};
    for (const r of list) {
      if (!wanted.has(r._day)) continue;
      const counts = (result.dayCounts[r._day] ||= { total: 0 });
      counts.total++;
      counts[r.type] = (counts[r.type] || 0) + 1;
    }
    return result;
  },

  // Upcoming (pre-save) releases from Release List, soonest first. The page sends today as from,
  // in the viewer's time zone, so releases that are already out drop off.
  "/api/upcoming": (params) => {
    const from = params.get("from") || "";
    const matcher = createMatcher(params.get("q"));
    const hiddenKeys = showsHidden(params) ? new Set() : hiddenArtistKeys();
    const items = index.preReleases.filter((r) => (!from || !r._day || r._day >= from) && (!matcher || matcher(r)) && !hiddenKeys.has(discoverArtistKey(r)));
    return { items: items.map((r) => ({ ...publicAlbum(r, false), day: r._day })) };
  },

  "/api/random": (params) => {
    const kind = params.get("kind");
    // A pick comes from what the search shows
    const matcher = createMatcher(params.get("q"));
    const searched = (list) => (matcher ? list.filter(matcher) : list);
    if (kind === "artist") {
      const artists = searched(index.artists);
      return artists.length ? { artist: publicArtist(pick(artists)) } : null;
    }
    if (kind === "discover") {
      // Pick an artist first so a large discography is not favored, then one of their releases
      const types = typeSet(params);
      const byArtist = new Map();
      for (const r of searched(discoverPool(params).pool)) {
        if (!types.has(r.type)) continue;
        const key = r.artistUri || r.artist;
        const list = byArtist.get(key);
        if (list) list.push(r);
        else byArtist.set(key, [r]);
      }
      if (byArtist.size === 0) return null;
      const album = pick(pick([...byArtist.values()]));
      return { album: publicAlbum(album, album.isSaved) };
    }
    const range = dayRange(params);
    const albums = searched(index.albums).filter(range.test);
    return albums.length ? { album: publicAlbum(pick(albums), true) } : null;
  },
};

// ---------------------------------------------------------------------------
// Sync endpoints (SYNC_PORT only)
// ---------------------------------------------------------------------------
// Writes go one at a time through a private temp file, so overlapping pushes cannot interleave or clobber each other's
// temp file and the snapshot on disk is always one complete push
let writeQueue = Promise.resolve();
let writeCount = 0;

// Changes to the hidden list build on the stored one, so each waits for the previous to be written
let hiddenQueue = Promise.resolve();

function changeHidden(change) {
  const done = hiddenQueue.then(async () => {
    refreshHidden();
    await writeSnapshot(HIDDEN_FILE, { artists: change(hidden.artists) });
    // Two writes can share a file time, which would look unchanged
    hidden.mtimeMs = -1;
    refreshHidden();
    return { artists: hidden.artists };
  });
  hiddenQueue = done.catch(() => {});
  return done;
}

function writeSnapshot(file, snapshot) {
  const run = async () => {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${++writeCount}.tmp`;
    try {
      await fs.promises.writeFile(tmp, JSON.stringify(snapshot));
      await fs.promises.rename(tmp, file);
    } catch (err) {
      await fs.promises.rm(tmp, { force: true });
      throw err;
    }
  };
  const done = writeQueue.then(run);
  writeQueue = done.catch(() => {});
  return done;
}

function writeSnapshotSync(file, snapshot) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${file}.${process.pid}.${++writeCount}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(snapshot));
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

function foreignProviderOf(uri) {
  if (typeof uri !== "string") return null;
  for (const other of OTHER_PROVIDERS) {
    if (uri.startsWith(`${other}:`)) return other;
  }
  return null;
}

function findForeignInList(list, withArtistUri = false) {
  if (!Array.isArray(list)) return null;
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const found = foreignProviderOf(entry.uri) || (withArtistUri ? foreignProviderOf(entry.artistUri) : null);
    if (found) return found;
  }
  return null;
}

function findForeignInKeys(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  for (const key of Object.keys(obj)) {
    const found = foreignProviderOf(key);
    if (found) return found;
  }
  return null;
}

function validateSnapshot(input, foreign, rawCount, keptCount) {
  if (input.provider !== undefined && input.provider !== null && input.provider !== "" && input.provider !== PROVIDER) {
    const other = Object.hasOwn(PROVIDERS, input.provider) ? PROVIDERS[input.provider].label : null;
    return {
      status: 409,
      error: other ? `wrong provider: this server is for ${PROVIDER_LABEL}, not ${other}` : `wrong provider: this server is for ${PROVIDER_LABEL}`,
    };
  }
  if (foreign) {
    return { status: 409, error: `wrong provider: this server is for ${PROVIDER_LABEL}, not ${PROVIDERS[foreign].label}` };
  }
  if (rawCount > 0 && keptCount === 0) {
    return { status: 400, error: `incompatible snapshot: no valid ${PROVIDER_LABEL} entries` };
  }
  return null;
}

function inspectLibraryInput(input) {
  const rawAlbums = Array.isArray(input.albums) ? input.albums : [];
  const rawArtists = Array.isArray(input.artists) ? input.artists : [];
  const albums = cleanAlbums(rawAlbums);
  const artists = cleanArtists(rawArtists);
  const foreign = findForeignInList(rawAlbums, true) || findForeignInList(rawArtists);
  const invalid = validateSnapshot(input, foreign, rawAlbums.length + rawArtists.length, albums.length + artists.length);
  return { albums, artists, invalid };
}

function inspectReleasesInput(input) {
  const rawItems = Array.isArray(input.items) ? input.items : [];
  const rawSync = input.sync && typeof input.sync === "object" && !Array.isArray(input.sync) ? input.sync : null;
  const rawPreReleases = Array.isArray(rawSync?.preReleases) ? rawSync.preReleases : [];
  const rawArtistTotals =
    rawSync?.artistTotals && typeof rawSync.artistTotals === "object" && !Array.isArray(rawSync.artistTotals)
      ? Object.keys(rawSync.artistTotals)
      : [];
  const items = cleanAlbums(rawItems);
  const sync = cleanReleaseSync(rawSync);
  const foreign = findForeignInList(rawItems, true) || findForeignInList(rawPreReleases, true) || findForeignInKeys(rawSync?.artistTotals);
  const rawCount = rawItems.length + rawPreReleases.length + rawArtistTotals.length;
  const keptCount = items.length + sync.preReleases.length + Object.keys(sync.artistTotals).length;
  const invalid = validateSnapshot(input, foreign, rawCount, keptCount);
  return { items, sync, invalid };
}

// A bare array is accepted too, which is the shape of Random Library's JSON export
const SYNCS = {
  "/api/library": async (body) => {
    const input = Array.isArray(body) ? { albums: body } : body;
    const { albums, artists, invalid } = inspectLibraryInput(input);
    if (invalid) return invalid;
    const next = {
      syncedAt: new Date().toISOString(),
      albums,
      artists,
      groupColors: cleanColors(input.groupColors),
    };
    await writeSnapshot(LIBRARY_FILE, next);
    library = next;
    return { albums: library.albums.length, artists: library.artists.length };
  },
  "/api/releases": async (body) => {
    const input = Array.isArray(body) ? { items: body } : body;
    const { items: rawItems, sync: rawSync, invalid } = inspectReleasesInput(input);
    if (invalid) return invalid;
    const { items, sync } = dedupeReleases(rawItems, rawSync);
    const settings = input.settings && typeof input.settings === "object" ? input.settings : {};
    const next = {
      syncedAt: new Date().toISOString(),
      items,
      settings: {
        groupColors: cleanColors(settings.groupColors),
        groupBy: oneOf(settings.groupBy, GROUP_MODES),
        releasesOrder: oneOf(settings.releasesOrder, GROUP_ORDERS),
        defaultRange: oneOf(settings.defaultRange, DEFAULT_RANGES),
        sortOrder: oneOf(settings.sortOrder, SORT_ORDERS),
        allowedTypes: cleanTypes(settings.allowedTypes),
      },
      sync,
    };
    await writeSnapshot(RELEASES_FILE, next);
    releases = next;
    return { items: releases.items.length, syncedAt: releases.syncedAt };
  },
  // Hides and restores artists one at a time, so two devices or services never overwrite each other's list
  "/api/hidden": async (body) => {
    const remove = new Set(Array.isArray(body.remove) ? body.remove.filter((uri) => typeof uri === "string") : []);
    const add = cleanHidden({ artists: Array.isArray(body.add) ? body.add.map((entry) => ({ hiddenAt: Date.now(), ...entry })) : [] });
    if (Array.isArray(body.add) && body.add.length > add.length) return { status: 400, error: "expected artists with a uri, name and releases" };
    const added = new Set(add.map(({ uri }) => uri));
    return changeHidden((artists) => [...artists.filter(({ uri }) => !remove.has(uri) && !added.has(uri)), ...add].slice(-MAX_HIDDEN));
  },
};

function readSnapshot(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function loadSnapshots() {
  const lib = readSnapshot(LIBRARY_FILE);
  if (lib) {
    const input = Array.isArray(lib) ? { albums: lib } : lib;
    const { albums, artists, invalid } = inspectLibraryInput(input);
    if (invalid) console.warn(`library snapshot on disk (${LIBRARY_FILE}): ${invalid.error}`);
    library = {
      syncedAt: input.syncedAt || null,
      albums,
      artists,
      groupColors: cleanColors(input.groupColors),
    };
  }
  const rel = readSnapshot(RELEASES_FILE);
  if (rel) {
    const input = Array.isArray(rel) ? { items: rel } : rel;
    const { items: rawItems, sync: rawSync, invalid } = inspectReleasesInput(input);
    if (invalid) console.warn(`releases snapshot on disk (${RELEASES_FILE}): ${invalid.error}`);
    const { items, sync, dropped } = dedupeReleases(rawItems, rawSync);
    releases = {
      syncedAt: input.syncedAt || null,
      items,
      settings: input.settings || {},
      sync,
    };
    if (dropped > 0) {
      try {
        writeSnapshotSync(RELEASES_FILE, releases);
        console.log(`cleaned ${dropped} duplicate release(s) from ${RELEASES_FILE}`);
      } catch (err) {
        console.warn(`could not write cleaned releases snapshot (${RELEASES_FILE}):`, err.message);
      }
    }
  }
  rebuildIndex();
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
function send(req, res, status, body, headers = {}) {
  const all = { "Cache-Control": "no-cache", ...SECURITY_HEADERS, ...headers };
  if (body.length > 1024 && all["Content-Type"] !== "image/png" && /gzip/.test(req.headers["accept-encoding"] || "")) {
    body = zlib.gzipSync(body);
    all["Content-Encoding"] = "gzip";
    all.Vary = "Accept-Encoding";
  }
  res.writeHead(status, all);
  res.end(body);
}

function sendJson(req, res, status, value, headers) {
  send(req, res, status, JSON.stringify(value), { "Content-Type": "application/json", ...headers });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Open pages listen here and reload their view as soon as a push lands
const eventClients = new Set();
const pullCache = new Map();
const staticCache = new Map();
let eventPing = null;

function removeClient(res) {
  eventClients.delete(res);
  if (eventClients.size === 0 && eventPing) {
    clearInterval(eventPing);
    eventPing = null;
  }
}

function handleEvents(req, res) {
  if (eventClients.size >= MAX_EVENT_CLIENTS) return send(req, res, 503, "too many listeners");
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
  res.write("retry: 5000\n\n");
  eventClients.add(res);
  if (!eventPing) eventPing = setInterval(() => broadcast(": ping"), EVENT_PING_MS).unref();
  const cleanup = () => removeClient(res);
  req.on("close", cleanup);
  res.on("error", cleanup);
}

function broadcast(message) {
  const payload = message + "\n\n";
  for (const client of eventClients) {
    if (client.destroyed || client.writableEnded) {
      removeClient(client);
      continue;
    }
    try {
      client.write(payload);
    } catch {
      removeClient(client);
    }
  }
}

function closeEvents() {
  for (const client of eventClients) client.end();
  eventClients.clear();
  if (eventPing) {
    clearInterval(eventPing);
    eventPing = null;
  }
}

async function handleSync(req, res, sync) {
  if (req.method === "OPTIONS") return send(req, res, 204, "", CORS_HEADERS);
  // Browsers always send Origin on a PUT. Refusing other origins also covers a page that reaches
  // this port through DNS rebinding, which CORS cannot stop because the request looks same-origin.
  const origin = req.headers.origin;
  if (origin && origin !== SYNC_ORIGIN) return send(req, res, 403, "origin not allowed", CORS_HEADERS);
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    body = null;
  }
  if (!body || typeof body !== "object") return send(req, res, 400, "expected a JSON snapshot", CORS_HEADERS);
  const result = await sync(body);
  if (result.error) return send(req, res, result.status, result.error, CORS_HEADERS);
  rebuildIndex();
  sendJson(req, res, 200, result, CORS_HEADERS);
  broadcast(`event: sync\ndata: ${new URL(req.url, "http://localhost").pathname.split("/").pop()}`);
}

// The apps load the stored snapshots back, so another device can skip its own sync. Both ports serve them:
// the public port already shows the same albums and releases, and only the service's client gets CORS access.
const PULLS = {
  "/api/sync/library": () => library,
  "/api/sync/releases": () => releases,
};

// The hidden-artist list changes under other containers too, so it is read fresh instead of cached
function sendHidden(req, res) {
  const origin = req.headers.origin;
  if (origin && origin !== SYNC_ORIGIN) return send(req, res, 403, "origin not allowed", CORS_HEADERS);
  refreshHidden();
  sendJson(req, res, 200, { artists: hidden.artists }, CORS_HEADERS);
}

// The page and manifest name the service; the page also tells the script which one it is
function branded(file, data) {
  if (PROVIDER === "spotify") return data;
  if (file.endsWith(".svg")) return data.toString("utf8").replaceAll("#1ed760", PROVIDERS[PROVIDER].accent || "#ffffff");
  if (!/\.(html|webmanifest)$/.test(file)) return data;
  return data
    .toString("utf8")
    .replaceAll("Spotify", PROVIDER_LABEL)
    .replace('data-provider="spotify"', `data-provider="${PROVIDER}"${PROVIDER === "apple" ? ` data-storefront="${STOREFRONT}"` : ""}`);
}

function createServer(allowWrite) {
  return http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      return send(req, res, 400, "bad request");
    }

    if (req.method !== "GET") {
      const sync = allowWrite && (req.method === "PUT" || req.method === "OPTIONS") ? SYNCS[url.pathname] : null;
      if (!sync) return send(req, res, 405, "read-only");
      handleSync(req, res, sync).catch((err) => {
        console.error("sync failed:", err);
        if (!res.headersSent) send(req, res, 500, "internal error", CORS_HEADERS);
      });
      return;
    }

    if (url.pathname === "/api/events") return handleEvents(req, res);
    if (url.pathname === "/api/sync/hidden") return sendHidden(req, res);

    const pull = PULLS[url.pathname];
    if (pull) {
      const origin = req.headers.origin;
      if (origin && origin !== SYNC_ORIGIN) return send(req, res, 403, "origin not allowed", CORS_HEADERS);
      let cached = pullCache.get(url.pathname);
      if (!cached) {
        // Leave out the search fields the index adds to each entry
        const raw = Buffer.from(JSON.stringify(pull(), (key, value) => (key.startsWith("_") ? undefined : value)));
        cached = { raw, gzip: raw.length > 1024 ? zlib.gzipSync(raw) : null };
        pullCache.set(url.pathname, cached);
      }
      const useGzip = cached.gzip && /gzip/.test(req.headers["accept-encoding"] || "");
      const headers = { "Cache-Control": "no-cache", ...SECURITY_HEADERS, "Content-Type": "application/json", ...CORS_HEADERS };
      if (useGzip) {
        headers["Content-Encoding"] = "gzip";
        headers.Vary = "Accept-Encoding";
      }
      res.writeHead(200, headers);
      return res.end(useGzip ? cached.gzip : cached.raw);
    }

    const query = QUERIES[url.pathname];
    if (query) {
      try {
        const result = query(url.searchParams);
        return result ? sendJson(req, res, 200, result) : send(req, res, 404, "not found");
      } catch (err) {
        console.error("query failed:", err);
        return send(req, res, 500, "internal error");
      }
    }

    const entry = STATIC_FILES[url.pathname];
    if (!entry) return send(req, res, 404, "not found");
    // Non-Spotify providers use service-specific PNG icons
    const file = PROVIDER !== "spotify" && entry[0].endsWith(".png") ? `${PROVIDER}-${entry[0]}` : entry[0];
    const cacheKey = `${PROVIDER}:${file}`;
    const sendStatic = (cached) => {
      if (req.headers["if-none-match"] === cached.etag) {
        res.writeHead(304, { "Cache-Control": "no-cache", ETag: cached.etag, ...SECURITY_HEADERS });
        return res.end();
      }
      const useGzip = cached.gzip && /gzip/.test(req.headers["accept-encoding"] || "");
      const headers = { "Cache-Control": "no-cache", ETag: cached.etag, ...SECURITY_HEADERS, "Content-Type": entry[1] };
      if (useGzip) {
        headers["Content-Encoding"] = "gzip";
        headers.Vary = "Accept-Encoding";
      }
      res.writeHead(200, headers);
      res.end(useGzip ? cached.gzip : cached.raw);
    };
    const cachedStatic = staticCache.get(cacheKey);
    if (cachedStatic) return sendStatic(cachedStatic);
    fs.readFile(path.join(PUBLIC_DIR, file), (err, data) => {
      if (err) return send(req, res, 404, "not found");
      const raw = Buffer.from(branded(entry[0], data));
      const etag = `"${crypto.createHash("sha1").update(raw).digest("base64url")}"`;
      const gzip = raw.length > 1024 && entry[1] !== "image/png" ? zlib.gzipSync(raw) : null;
      const built = { raw, gzip, etag };
      staticCache.set(cacheKey, built);
      sendStatic(built);
    });
  });
}

if (require.main === module) {
  loadSnapshots();
  badges.start();
  const servers = [
    createServer(false).listen(PORT, () => console.log(`Streaming Library v${APP_VERSION} (${PROVIDER_LABEL}): read-only site listening on :${PORT}`)),
    createServer(true).listen(SYNC_PORT, () => console.log(`sync endpoint listening on :${SYNC_PORT} (data: ${DATA_DIR})`)),
  ];

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      badges.stop();
      closeEvents();
      let open = servers.length;
      for (const server of servers) {
        server.close(() => --open === 0 && process.exit(0));
        server.closeIdleConnections();
      }
    });
  }
}

module.exports = { createServer, loadSnapshots, closeEvents, badges, releaseKey };
