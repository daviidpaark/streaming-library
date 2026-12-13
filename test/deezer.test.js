const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "streaming-library-deezer-"));
process.env.DATA_DIR = dataDir;
process.env.PROVIDER = "deezer";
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

test("deezer: keeps only deezer entries, serves Deezer branding and icons", async () => {
  const res = await put("/api/library", {
    provider: "deezer",
    albums: [
      { uri: "deezer:album:1", name: "Kept", artist: "A", artistUri: "deezer:artist:9", imageUrl: "https://cdn-images.dzcdn.net/images/cover/a/500x500-000000-80-0-0.jpg" },
      { uri: "deezer:playlist:2", name: "Dropped", artist: "A" },
    ],
    artists: [{ uri: "deezer:artist:9", name: "A" }, { uri: "deezer:track:8", name: "B" }],
  });
  assert.deepEqual(await res.json(), { albums: 1, artists: 1 });

  const meta = await (await fetch(syncUrl + "/api/meta")).json();
  assert.equal(meta.provider, "deezer");
  const artist = await (await fetch(syncUrl + "/api/artist?uri=deezer:artist:9")).json();
  assert.equal(artist.items[0].name, "Kept");

  const page = await (await fetch(syncUrl + "/")).text();
  assert.match(page, /<title>Deezer Library<\/title>/);
  assert.match(page, /data-provider="deezer"/);
  assert.doesNotMatch(page, /Spotify|data-storefront/);

  const manifest = await (await fetch(syncUrl + "/manifest.webmanifest")).json();
  assert.equal(manifest.name, "Deezer Library");
  for (const icon of manifest.icons) {
    const iconRes = await fetch(`${syncUrl}/${icon.src}`);
    assert.equal(iconRes.status, 200, icon.src);
    assert.equal(iconRes.headers.get("content-type"), icon.type);
    if (icon.src.endsWith(".svg")) {
      assert.match(await iconRes.text(), /#a238ff/);
    }
  }
});

test("deezer: not-yet-released albums are kept for Coming Soon, and only deezer.com may push from a browser", async () => {
  const res = await put(
    "/api/releases",
    { provider: "deezer", items: [], sync: { preReleases: [{ uri: "deezer:album:5", name: "Soon", artist: "A", releaseDate: "2999-01-01" }] } },
    { Origin: "https://www.deezer.com" },
  );
  assert.equal(res.status, 200);
  const upcoming = await (await fetch(syncUrl + "/api/upcoming")).json();
  assert.deepEqual(upcoming.items.map((r) => r.uri), ["deezer:album:5"]);

  const refused = await put("/api/releases", { items: [] }, { Origin: "https://music.apple.com" });
  assert.equal(refused.status, 403);
});

test("deezer: rejects other services' snapshots without clearing stored data", async () => {
  const before = await (await fetch(syncUrl + "/api/sync/library")).json();
  for (const [label, uri] of [["Spotify", "spotify:album:2"], ["Tidal", "tidal:album:2"], ["Apple Music", "apple:album:2"]]) {
    const res = await put("/api/library", { albums: [{ uri, name: "Wrong", artist: "A" }], artists: [] });
    assert.equal(res.status, 409);
    assert.match(await res.text(), new RegExp(`Deezer, not ${label}`));
  }
  const after = await (await fetch(syncUrl + "/api/sync/library")).json();
  assert.deepEqual(after.albums, before.albums);
});
