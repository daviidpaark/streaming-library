const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "streaming-library-tidal-"));
process.env.DATA_DIR = dataDir;
process.env.PROVIDER = "tidal";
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

test("tidal: keeps only tidal entries and names the service", async () => {
  const res = await put("/api/library", {
    albums: [
      { uri: "tidal:album:1", name: "Kept", artist: "A", artistUri: "tidal:artist:9", imageUrl: "https://resources.tidal.com/images/a/b/640x640.jpg" },
      { uri: "tidal:playlist:2", name: "Dropped", artist: "A" },
    ],
    artists: [{ uri: "tidal:artist:9", name: "A" }, { uri: "tidal:track:8", name: "B" }],
  });
  assert.deepEqual(await res.json(), { albums: 1, artists: 1 });

  const meta = await (await fetch(syncUrl + "/api/meta")).json();
  assert.equal(meta.provider, "tidal");
  const artist = await (await fetch(syncUrl + "/api/artist?uri=tidal:artist:9")).json();
  assert.equal(artist.items[0].name, "Kept");

  const page = await (await fetch(syncUrl + "/")).text();
  assert.match(page, /<title>Tidal Library<\/title>/);
  assert.match(page, /data-provider="tidal"/);
  assert.doesNotMatch(page, /Spotify/);
  assert.match(await (await fetch(syncUrl + "/manifest.webmanifest")).text(), /"Tidal Library"/);
});

test("tidal: not-yet-released albums are kept for Coming Soon, and Tidal's origin may push", async () => {
  const res = await put(
    "/api/releases",
    { items: [], sync: { preReleases: [{ uri: "tidal:album:5", name: "Soon", artist: "A", releaseDate: "2999-01-01" }, { uri: "tidal:track:6", name: "No" }] } },
    { Origin: "https://desktop.tidal.com" },
  );
  assert.equal(res.status, 200);
  const upcoming = await (await fetch(syncUrl + "/api/upcoming")).json();
  assert.deepEqual(upcoming.items.map((r) => r.uri), ["tidal:album:5"]);

  const refused = await put("/api/releases", { items: [] }, { Origin: "https://xpui.app.spotify.com" });
  assert.equal(refused.status, 403);
});

test("tidal: rejects Spotify and incompatible snapshots without clearing stored data", async () => {
  const beforeLib = await (await fetch(syncUrl + "/api/sync/library")).json();
  const beforeRel = await (await fetch(syncUrl + "/api/sync/releases")).json();

  const badLibraries = [
    { albums: [{ uri: "spotify:album:2", name: "Wrong", artist: "A" }], artists: [] },
    { albums: [], artists: [{ uri: "spotify:artist:8", name: "Wrong" }] },
    [{ uri: "spotify:album:2", name: "Bare Array", artist: "A" }],
    {
      albums: [
        { uri: "tidal:album:1", name: "Kept", artist: "A" },
        { uri: "spotify:album:2", name: "Mixed", artist: "A" },
      ],
      artists: [],
    },
    { provider: "spotify", albums: [], artists: [] },
  ];
  for (const body of badLibraries) {
    const res = await put("/api/library", body);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /Tidal, not Spotify/);
  }

  const badReleases = [
    { items: [{ uri: "spotify:album:2", name: "Wrong", artist: "A" }] },
    { items: [], sync: { preReleases: [{ uri: "spotify:prerelease:6", name: "Soon" }] } },
    { items: [], sync: { artistTotals: { "spotify:artist:8": 3 } } },
  ];
  for (const body of badReleases) {
    for (const headers of [{}, { Origin: "https://desktop.tidal.com" }]) {
      const res = await put("/api/releases", body, headers);
      assert.equal(res.status, 409);
      assert.match(await res.text(), /Tidal, not Spotify/);
    }
  }

  const badForeign = await put("/api/library", { albums: [{ uri: "qobuz:album:1", name: "Other", artist: "A" }], artists: [] });
  assert.equal(badForeign.status, 400);
  assert.match(await badForeign.text(), /no valid Tidal entries/);

  const badApple = await put("/api/library", { albums: [{ uri: "apple:album:1", name: "Other", artist: "A" }], artists: [] });
  assert.equal(badApple.status, 409);
  assert.match(await badApple.text(), /Tidal, not Apple Music/);

  const goodWithProvider = await put("/api/library", {
    provider: "tidal",
    albums: beforeLib.albums,
    artists: beforeLib.artists,
  });
  assert.equal(goodWithProvider.status, 200);

  const afterLib = await (await fetch(syncUrl + "/api/sync/library")).json();
  const afterRel = await (await fetch(syncUrl + "/api/sync/releases")).json();
  assert.deepEqual(afterLib.albums, beforeLib.albums);
  assert.deepEqual(afterLib.artists, beforeLib.artists);
  assert.deepEqual(afterRel.sync.preReleases, beforeRel.sync.preReleases);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, "library.json"), "utf8")).albums, beforeLib.albums);
});

test("tidal: collapses duplicate releases in releases, discover, artist discographies, and upcoming", async () => {
  await put("/api/library", {
    albums: [{ uri: "tidal:album:saved2", name: "Same Title", artist: "Artist A", artistUri: "tidal:artist:1", type: "album", releaseDate: "2026-12-04", trackCount: 10 }],
    artists: [{ uri: "tidal:artist:1", name: "Artist A" }],
  });
  await put("/api/releases", {
    items: [
      { uri: "tidal:album:dup1", name: "Same Title", artist: "Artist A", artistUri: "tidal:artist:1", type: "album", releaseDate: "2026-12-04", trackCount: 10 },
      { uri: "tidal:album:saved2", name: "same title", artist: "artist a", artistUri: "tidal:artist:1", type: "album", releaseDate: "2026-12-04", trackCount: 10 },
      { uri: "tidal:album:clean", name: "Unsaved Cut", artist: "Artist A", artistUri: "tidal:artist:1", type: "single", releaseDate: "2026-12-03", trackCount: 1 },
      { uri: "tidal:album:explicit", name: "Unsaved Cut", artist: "Artist A", artistUri: "tidal:artist:1", type: "single", releaseDate: "2026-12-03", trackCount: 1, explicit: true },
      { uri: "tidal:album:albumcut", name: "Unsaved Cut", artist: "Artist A", artistUri: "tidal:artist:1", type: "album", releaseDate: "2026-12-05", trackCount: 10 },
    ],
    sync: {
      preReleases: [
        { uri: "tidal:album:pre1", name: "In Waves", artist: "Oklou, rob", type: "album", releaseDate: "2999-01-01", trackCount: 12 },
        { uri: "tidal:album:pre2", name: "In Waves", artist: "Oklou, Rob", type: "album", releaseDate: "2999-01-01", trackCount: 12, explicit: true },
      ],
    },
  });

  const meta = await (await fetch(syncUrl + "/api/meta")).json();
  assert.equal(meta.releases.count, 3);

  const rel = await (await fetch(syncUrl + "/api/releases")).json();
  assert.deepEqual(
    rel.items.map((r) => r.uri),
    ["tidal:album:albumcut", "tidal:album:saved2", "tidal:album:explicit"],
  );
  assert.equal(rel.items[1].isSaved, true);

  const discover = await (await fetch(syncUrl + "/api/discover?types=album,ep,single&saved=1&sort=name-asc")).json();
  assert.deepEqual(
    discover.items.map((r) => [r.uri, r.editions?.length]),
    [
      ["tidal:album:saved2", undefined],
      ["tidal:album:albumcut", 2],
    ],
  );

  const artist = await (await fetch(syncUrl + "/api/artist?uri=tidal:artist:1")).json();
  assert.equal(artist.items.length, 2);
  const sameTitle = artist.items.find((a) => a.name.toLowerCase() === "same title");
  assert.equal(sameTitle.uri, "tidal:album:saved2");
  assert.equal(sameTitle.editions, undefined);

  const upcoming = await (await fetch(syncUrl + "/api/upcoming")).json();
  assert.deepEqual(upcoming.items.map((r) => r.uri), ["tidal:album:pre2"]);
});
