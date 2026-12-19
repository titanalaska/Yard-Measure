// No Playwright test may reach the real map services (12/18/26).
//
// Why: index.html draws its map from outside servers (Esri, Anchorage, Mat-Su: aerial tiles, lot lines,
// address lookup). From file:// those servers ANSWER (a probe on 12/18/26: every tile 200, CORS allowed),
// so every test that loaded the page was downloading real aerial imagery, and the suite's speed and
// stability rode on the internet and on three public servers. At 4 workers on 12/18/26, cold tests stalled
// 10-27 s on simple clicks. So now, in every spec (they all take `test` from ./no-real-maps.js):
//   1. every browser context starts with a default stub: a map-service request is answered at once with a
//      blank tile, or "nothing found" for an address lookup, unless the test routes it itself (a page.route
//      in the test wins over the default);
//   2. the browser cannot resolve the map services' names at all, so even a request that slips past every
//      stub cannot reach the real servers (and the suite never needs the internet);
//   3. a request that does get past the stubs and asks the network is a LEAK, and the test fails.
// This file pins those three, the rule that tells a stub from the network, the list of blocked services
// against what the pages name, and the rule that every spec takes `test` from ./no-real-maps.js.
// The pattern is Shovel Command's test/no-real-weather.js (11/14/26).
const fs = require('fs');
const path = require('path');
const { test, expect, reachedNetwork, isBlocked, BLANK_PNG, NO_CANDIDATES } = require('./no-real-maps.js');
const { ORIGIN, loadApp } = require('./helpers');

// What a request looks like when Chromium reports it. Shovel Command worked the cases out from a probe of
// Playwright 1.63 (11/14/26), the version here: a request a route fulfilled has no server address; one a
// route aborted fails as ERR_FAILED (route.abort()) or ERR_BLOCKED_BY_CLIENT.Inspector
// (route.abort('blockedbyclient')); one that went to the network either connected (an address) or failed
// in the network stack.
test.describe('what counts as having reached the network', () => {
  const cases = [
    ['a route fulfilled it: no server address, no error', { serverAddr: null }, false],
    ['a route aborted it: ERR_FAILED', { errorText: 'net::ERR_FAILED' }, false],
    ['a route aborted it as blocked: ERR_BLOCKED_BY_CLIENT.Inspector', { errorText: 'net::ERR_BLOCKED_BY_CLIENT.Inspector' }, false],
    ['the page closed under it: ERR_ABORTED', { errorText: 'net::ERR_ABORTED' }, false],
    ['it connected: the server has an address', { serverAddr: { ipAddress: '203.0.113.7', port: 443 } }, true],
    ['the name did not resolve', { errorText: 'net::ERR_NAME_NOT_RESOLVED' }, true],
    ['the machine is offline', { errorText: 'net::ERR_INTERNET_DISCONNECTED' }, true],
    ['the connection was refused', { errorText: 'net::ERR_CONNECTION_REFUSED' }, true],
    ['the connection timed out', { errorText: 'net::ERR_CONNECTION_TIMED_OUT' }, true],
    ['the proxy could not be reached', { errorText: 'net::ERR_PROXY_CONNECTION_FAILED' }, true],
    ['the certificate was refused', { errorText: 'net::ERR_CERT_AUTHORITY_INVALID' }, true],
    ['nothing was reported at all', {}, false],
  ];
  for (const [name, report, want] of cases) {
    test(name, () => { expect(reachedNetwork(report)).toBe(want); });
  }
});

// One real address per service, as index.html builds them (tile 17/37159/10958 is the Anchorage tile a
// probe saw the page ask for at zoom 17 over helpers.js's ORIGIN).
const TILE_ESRI = 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/17/37159/10958';
const TILE_MOA = 'https://www.ancgis.com/arcgis/rest/services/imagery_public/Photo_2024/MapServer/tile/17/37159/10958';
const TILE_MSB = 'https://maps.matsugov.us/imagery/rest/services/Imagery/AerialMosaic_2024_SP_Dyn/ImageServer/exportImage' +
  '?bbox=-16687000,8700000,-16686800,8700200&bboxSR=3857&imageSR=3857&size=256,256&format=jpgpng&f=image';
const LOOKUP_MOA = 'https://www.ancgis.com/arcgis/rest/services/Locators/MOA_Multirole_Locator/GeocodeServer/findAddressCandidates?f=json&SingleLine=100%20Example%20St&maxLocations=1&outSR=4326';
const LOOKUP_ESRI = 'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?f=json&singleLine=100%20Example%20St&maxLocations=1&outSR=4326';

// Which addresses are a map service, worked out by hand: the domain itself or any subdomain of one of
// ancgis.com, matsugov.us, arcgisonline.com, arcgis.com; never a name that only contains one.
test.describe('which addresses are a map service', () => {
  const cases = [
    [TILE_ESRI, true],
    [TILE_MOA, true],
    [TILE_MSB, true],
    [LOOKUP_MOA, true],
    [LOOKUP_ESRI, true],
    ['https://ancgis.com/', true],            // the bare domains: the resolver rule names them apart
    ['https://matsugov.us/', true],
    ['https://arcgisonline.com/', true],
    ['https://arcgis.com/', true],
    ['http://maps.matsugov.us/x', true],      // plain http is the same server
    ['https://MAPS.MATSUGOV.US/x', true],     // a URL's host is lower-cased before the match
    ['https://notancgis.com/', false],        // contains the name, is not under it
    ['https://myarcgis.com/', false],
    ['https://ancgis.com.example.net/', false],
    ['https://api.weather.gov/points/61.2,-149.9', false],
    ['file:///C:/Bootprint/index.html', false],
    ['data:image/png;base64,AAAA', false],
    ['about:blank', false],
    ['not a url', false],
    ['', false],
  ];
  for (const [href, want] of cases) {
    test(`${href || '(empty)'} -> ${want}`, () => { expect(isBlocked(href)).toBe(want); });
  }
});

// The pages under test, as helpers.js and library-import.spec.js find them (a mutant copy when the
// mutation check is running).
const REPO = path.resolve(__dirname, '..');
const PAGES = [process.env.BOOTPRINT_APP || 'index.html', process.env.BOOTPRINT_EXPORT || 'export.html'];

test('every outside address the pages name is on the blocked list, but for the SVG namespace', () => {
  const hosts = new Set();
  for (const f of PAGES) {
    const text = fs.readFileSync(path.join(REPO, f), 'utf8');
    for (const m of text.matchAll(/\bhttps?:\/\/([a-z0-9.-]+)/gi)) hosts.add(m[1].toLowerCase());
  }
  // Read off index.html by hand on 12/18/26 (export.html names no address):
  //   services.arcgisonline.com  Esri imagery (ESRI_TILES)
  //   www.ancgis.com             MOA imagery, MOA lot lines, MOA address lookup
  //   maps.matsugov.us           Mat-Su imagery, Mat-Su lot lines
  //   geocode.arcgis.com         Esri address lookup
  //   www.w3.org                 the xmlns of an inline SVG icon in the CSS: a name, never fetched
  // A new address here means a new outside service: put its domain in BLOCKED (no-real-maps.js), or, if
  // the page never fetches it, beside www.w3.org below.
  expect([...hosts].sort()).toEqual([
    'geocode.arcgis.com', 'maps.matsugov.us', 'services.arcgisonline.com', 'www.ancgis.com', 'www.w3.org',
  ]);
  expect([...hosts].filter((h) => !isBlocked('https://' + h + '/')).sort()).toEqual(['www.w3.org']);
});

// A spec that takes `test` straight from @playwright/test has no default stub and no guard, so a new spec
// could reach the real servers without anything failing. Read from the files themselves: only a statement
// that starts with import / const / let / var counts, so a comment that names the package is not a use.
// Playwright runs every *.spec.* and *.test.* file under tests/ (its default testMatch), so both count.
const SPEC_FILES = fs.readdirSync(__dirname).filter((f) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(f)).sort();
const DIRECT = /^\s*(?:import\b[^\n]*\bfrom\s+|(?:const|let|var)\b[^\n]*=\s*require\(\s*)['"]@playwright\/test['"]/m;
const SHARED = /^\s*(?:const|let|var)\b[^\n]*=\s*require\(\s*['"]\.\/no-real-maps(?:\.js)?['"]\s*\)/m;
const readSpec = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');

test.describe('every spec takes test/expect from ./no-real-maps.js', () => {
  test('the spec list is the real one, not an empty glob', () => {
    expect(SPEC_FILES).toEqual(expect.arrayContaining(['geometry.spec.js', 'compass.spec.js', 'no-real-maps.spec.js']));
  });

  test('no spec takes test/expect straight from @playwright/test', () => {
    expect(SPEC_FILES.filter((f) => DIRECT.test(readSpec(f)))).toEqual([]);
  });

  test('every spec requires ./no-real-maps.js', () => {
    expect(SPEC_FILES.filter((f) => !SHARED.test(readSpec(f)))).toEqual([]);
  });

  // The two patterns, on strings worked out by hand: what counts as a use of the package, and what does not.
  test('the patterns: a require or an import counts, a comment or another package does not', () => {
    for (const s of [
      "const { test, expect } = require('@playwright/test');",
      'const { test } = require("@playwright/test");',
      "const { test } = require( '@playwright/test' );",
      "import { test } from '@playwright/test';",
    ]) expect(DIRECT.test(s), s).toBe(true);
    for (const s of [
      "// takes test from '@playwright/test' no more",
      "const { test, expect } = require('./no-real-maps.js');",
      "const x = require('@playwright/test-utils');",
    ]) expect(DIRECT.test(s), s).toBe(false);
    expect(SHARED.test("const { test, expect } = require('./no-real-maps.js');")).toBe(true);
    expect(SHARED.test('const { test } = require("./no-real-maps")')).toBe(true);
    expect(SHARED.test("const { test } = require('@playwright/test');")).toBe(false);
    expect(SHARED.test("// require('./no-real-maps.js') is what a spec should say")).toBe(false);
  });
});

// A page with nothing on it, asking a map service the way the app does: a plain GET from the page.
async function ask(page, href) {
  return page.evaluate(async (u) => {
    try {
      const r = await fetch(u);
      const bytes = new Uint8Array(await r.arrayBuffer());
      return { status: r.status, type: r.headers.get('content-type'), length: bytes.length, text: new TextDecoder().decode(bytes) };
    } catch (e) { return { threw: true }; }
  }, href);
}
const cors = { 'access-control-allow-origin': '*' };

test('a page whose test chose nothing gets a blank tile and "nothing found", and the guard stays quiet', async ({ page, mapLeaks }) => {
  await page.goto('about:blank');
  // The blank PNG is 68 bytes (the module's own count) and starts with the PNG signature's "PNG".
  for (const tile of [TILE_ESRI, TILE_MOA, TILE_MSB]) {
    const got = await ask(page, tile);
    expect(got.status, tile).toBe(200);
    expect(got.type, tile).toBe('image/png');
    expect(got.length, tile).toBe(68);
    expect(got.text.slice(1, 4), tile).toBe('PNG');
  }
  for (const lookup of [LOOKUP_MOA, LOOKUP_ESRI]) {
    const got = await ask(page, lookup);
    expect([got.status, got.type, got.text], lookup).toEqual([200, 'application/json', '{"candidates":[]}']);
  }
  expect(BLANK_PNG.length).toBe(68);
  expect(NO_CANDIDATES).toBe('{"candidates":[]}');
  await page.waitForTimeout(200); // time for a leak to be reported, if there were one
  expect(mapLeaks).toEqual([]);
});

test('a stub the test chose answers, and wins over the default', async ({ page, mapLeaks }) => {
  await page.route((u) => u.hostname === 'services.arcgisonline.com', (route) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{"chosen":true}' }));
  await page.goto('about:blank');
  expect(await ask(page, TILE_ESRI)).toEqual({ status: 200, type: 'application/json', length: 15, text: '{"chosen":true}' });
  expect((await ask(page, TILE_MOA)).length).toBe(68); // a service the test did not route still gets the default
  expect(mapLeaks).toEqual([]);
});

// Every domain the page uses, and each bare domain, let through on purpose: 4 + 4 = 8 requests, and each
// must die at the resolver (ERR_NAME_NOT_RESOLVED), never connect. That pins the resolver rule for all of
// them, not only the one a test happened to try.
const LET_THROUGH = [TILE_ESRI, TILE_MOA, TILE_MSB, LOOKUP_ESRI,
  'https://ancgis.com/', 'https://matsugov.us/', 'https://arcgisonline.com/', 'https://arcgis.com/'];

test('requests a test lets through reach the network layer, are flagged, and still cannot reach a real server', async ({ page, mapLeaks }) => {
  await page.route((u) => isBlocked(u.href), (route) => route.continue());
  await page.goto('about:blank');
  for (const href of LET_THROUGH) expect(await ask(page, href), href).toEqual({ threw: true }); // never an answer
  await expect.poll(() => mapLeaks.length).toBe(8);
  for (const href of LET_THROUGH) {
    const line = mapLeaks.find((l) => l.startsWith('GET ' + href + ' '));
    expect(line, href).toContain('ERR_NAME_NOT_RESOLVED'); // the browser-level block is what stopped it
  }
  mapLeaks.length = 0; // this test wanted the leaks: clear them so the guard's own check at the end passes
});

test('a context a test makes with browser.newContext() has the same default and the same guard', async ({ browser, mapLeaks }) => {
  const ctx = await browser.newContext();
  try {
    const p = await ctx.newPage();
    await p.goto('about:blank');
    expect((await ask(p, TILE_ESRI)).length).toBe(68);
    await p.waitForTimeout(200);
    expect(mapLeaks).toEqual([]);
    await p.route((u) => isBlocked(u.href), (route) => route.continue());
    expect(await ask(p, TILE_ESRI)).toEqual({ threw: true });
    await expect.poll(() => mapLeaks.length).toBe(1); // the new context is watched: its leak is this test's
    mapLeaks.length = 0;
  } finally { await ctx.close(); }
});

// The real page, over the real file://, with nothing routed by the test: the map opens over helpers.js's
// ORIGIN (Anchorage) at zoom 17, lot lines go on, and an address is searched. Worked out from index.html:
//   * zoom 17 >= LOCAL_IMAGERY_MINZOOM (13), and ORIGIN (61.2181, -149.9003) is inside both MOA_BOUNDS
//     and MSB_BOUNDS, so all three imagery sources ask for tiles: services.arcgisonline.com,
//     www.ancgis.com, maps.matsugov.us;
//   * lot lines add the MOA and Mat-Su exports (the same two hosts again);
//   * the map's centre is in MOA_BOUNDS, so sourceAt says 'moa' and the search asks MOA first, then Esri:
//     two lookups, www.ancgis.com then geocode.arcgis.com, and both answer "nothing found", so the app
//     says "No results found" (both answered, neither had a candidate);
//   * every one of those is answered by the default stub, so nothing reaches the network, and the page
//     logs no console error at all (the reason the default answers rather than refuses).
test('the real page asks every map service, and the default answers each one blank', async ({ page, mapLeaks }) => {
  const answered = new Set();
  const lookups = [];
  page.context().on('requestfinished', (req) => {
    if (!isBlocked(req.url())) return;
    const u = new URL(req.url());
    answered.add(u.hostname);
    if (u.pathname.endsWith('/findAddressCandidates')) lookups.push(u.hostname);
  });
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  await page.addInitScript((view) => {
    localStorage.setItem('yardMeasureLocationConsent', 'no');
    localStorage.setItem('yardMeasureMapView', JSON.stringify(view));
  }, { lng: ORIGIN.lng, lat: ORIGIN.lat, zoom: 17 });
  await loadApp(page);
  await page.waitForFunction(() => mapReady, null, { timeout: 15000 });
  await page.click('#parcel-btn');
  await page.fill('#map-search-input', '100 Example St');
  await page.click('#map-search-btn');
  await expect(page.locator('#toast')).toHaveText('No results found');
  await expect.poll(() => [...answered].sort()).toEqual(
    ['geocode.arcgis.com', 'maps.matsugov.us', 'services.arcgisonline.com', 'www.ancgis.com']);
  expect(lookups).toEqual(['www.ancgis.com', 'geocode.arcgis.com']);
  expect(consoleErrors).toEqual([]);
  expect(mapLeaks).toEqual([]);
});

// The guard's own failure is pinned with test.fail(): this test passes only if the test below it FAILS, which
// it does only because the guard throws when the test ends with a leak still in the list. If the guard went
// quiet, the body would pass, test.fail() would call that a failure, and this file would go red.
test('a test that ends with a leak in the list fails (expected to fail: that is the guard working)', async ({ page, mapLeaks }) => {
  test.fail();
  await page.route((u) => isBlocked(u.href), (route) => route.continue());
  await page.goto('about:blank');
  expect(await ask(page, TILE_ESRI)).toEqual({ threw: true });
  await expect.poll(() => mapLeaks.length).toBe(1); // and it is left there on purpose
});
