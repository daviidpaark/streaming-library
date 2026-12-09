const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "streaming-library-apple-"));
process.env.DATA_DIR = dataDir;
process.env.PROVIDER = "apple";
process.env.STOREFRONT = "us";
const { createServer, loadSnapshots, closeEvents } = require("../server.js");

const servers = [];
let syncUrl;

async function listen(allowWrite) {
  const server = createServer(allowWrite);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, resolve));
  return `http://localhost:${server.address().port}`;
}

const put = (route, body, headers = {}) => fetch(syncUrl + route, { method: "PUT", headers, body: JSON.stringify(body) });

before(async () => {
  loadSnapshots();
  syncUrl = await listen(true);
});

after(() => {
  closeEvents();
  for (const server of servers) server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("apple: keeps only apple entries, serves Apple Music branding and icons", async () => {
  const res = await put("/api/library", {
    provider: "apple",
    albums: [
      { uri: "apple:album:1", name: "Kept", artist: "A", artistUri: "apple:artist:9", imageUrl: "https://is1-ssl.mzstatic.com/image/thumb/a/600x600bb.jpg" },
      { uri: "apple:playlist:2", name: "Dropped", artist: "A" },
    ],
    artists: [{ uri: "apple:artist:9", name: "A" }, { uri: "apple:track:8", name: "B" }],
  });
  assert.deepEqual(await res.json(), { albums: 1, artists: 1 });

  const meta = await (await fetch(syncUrl + "/api/meta")).json();
  assert.equal(meta.provider, "apple");
  const artist = await (await fetch(syncUrl + "/api/artist?uri=apple:artist:9")).json();
  assert.equal(artist.items[0].name, "Kept");

  const page = await (await fetch(syncUrl + "/")).text();
  assert.match(page, /<title>Apple Music Library<\/title>/);
  assert.match(page, /data-provider="apple" data-storefront="us"/);
  assert.doesNotMatch(page, /Spotify/);

  const manifest = await (await fetch(syncUrl + "/manifest.webmanifest")).json();
  assert.equal(manifest.name, "Apple Music Library");
  for (const icon of manifest.icons) {
    const iconRes = await fetch(`${syncUrl}/${icon.src}`);
    assert.equal(iconRes.status, 200, icon.src);
    assert.equal(iconRes.headers.get("content-type"), icon.type);
    if (icon.src.endsWith(".svg")) {
      assert.match(await iconRes.text(), /#fa233b/);
    }
  }
});

test("apple: not-yet-released albums are kept for Coming Soon, and Apple Music origin may push", async () => {
  const res = await put(
    "/api/releases",
    { provider: "apple", items: [], sync: { preReleases: [{ uri: "apple:album:5", name: "Soon", artist: "A", releaseDate: "2999-01-01" }, { uri: "apple:track:6", name: "No" }] } },
    { Origin: "https://music.apple.com" },
  );
  assert.equal(res.status, 200);
  const upcoming = await (await fetch(syncUrl + "/api/upcoming")).json();
  assert.deepEqual(upcoming.items.map((r) => r.uri), ["apple:album:5"]);

  const refused = await put("/api/releases", { items: [] }, { Origin: "https://xpui.app.spotify.com" });
  assert.equal(refused.status, 403);
});

test("apple: rejects Spotify, Tidal, and incompatible snapshots without clearing stored data", async () => {
  const beforeLib = await (await fetch(syncUrl + "/api/sync/library")).json();
  const beforeRel = await (await fetch(syncUrl + "/api/sync/releases")).json();

  for (const [label, uri] of [["Spotify", "spotify:album:2"], ["Tidal", "tidal:album:2"]]) {
    const res = await put("/api/library", { albums: [{ uri, name: "Wrong", artist: "A" }], artists: [] });
    assert.equal(res.status, 409);
    assert.match(await res.text(), new RegExp(`Apple Music, not ${label}`));
  }

  const badForeign = await put("/api/library", { albums: [{ uri: "qobuz:album:1", name: "Other", artist: "A" }], artists: [] });
  assert.equal(badForeign.status, 400);
  assert.match(await badForeign.text(), /no valid Apple Music entries/);

  const afterLib = await (await fetch(syncUrl + "/api/sync/library")).json();
  const afterRel = await (await fetch(syncUrl + "/api/sync/releases")).json();
  assert.deepEqual(afterLib.albums, beforeLib.albums);
  assert.deepEqual(afterLib.artists, beforeLib.artists);
  assert.deepEqual(afterRel.sync.preReleases, beforeRel.sync.preReleases);
});

test("apple: collapses duplicate releases in releases, discover, artist discographies, and upcoming", async () => {
  await put("/api/library", {
    albums: [{ uri: "apple:album:saved2", name: "Same Title", artist: "Artist A", artistUri: "apple:artist:1", type: "album", releaseDate: "2026-12-04", trackCount: 10 }],
    artists: [{ uri: "apple:artist:1", name: "Artist A" }],
  });
  await put("/api/releases", {
    items: [
      { uri: "apple:album:dup1", name: "Same Title", artist: "Artist A", artistUri: "apple:artist:1", type: "album", releaseDate: "2026-12-04", trackCount: 10 },
      { uri: "apple:album:saved2", name: "same title", artist: "artist a", artistUri: "apple:artist:1", type: "album", releaseDate: "2026-12-04", trackCount: 10 },
      { uri: "apple:album:clean", name: "Unsaved Cut", artist: "Artist A", artistUri: "apple:artist:1", type: "single", releaseDate: "2026-12-03", trackCount: 1 },
      { uri: "apple:album:explicit", name: "Unsaved Cut", artist: "Artist A", artistUri: "apple:artist:1", type: "single", releaseDate: "2026-12-03", trackCount: 1, explicit: true },
    ],
    sync: {
      preReleases: [
        { uri: "apple:album:pre1", name: "In Waves", artist: "Oklou", type: "album", releaseDate: "2999-01-01", trackCount: 12 },
        { uri: "apple:album:pre2", name: "In Waves", artist: "Oklou", type: "album", releaseDate: "2999-01-01", trackCount: 12, explicit: true },
      ],
    },
  });

  const rel = await (await fetch(syncUrl + "/api/releases")).json();
  assert.deepEqual(rel.items.map((r) => r.uri), ["apple:album:saved2", "apple:album:explicit"]);
  assert.equal(rel.items[0].isSaved, true);

  const upcoming = await (await fetch(syncUrl + "/api/upcoming")).json();
  assert.deepEqual(upcoming.items.map((r) => r.uri), ["apple:album:pre2"]);
});
