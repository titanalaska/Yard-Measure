// Where every Playwright spec gets `test` and `expect` (never from '@playwright/test' directly), so that
// no test can reach the real map services: the aerial imagery, the lot lines and the address search.
// The reason and the rules are in no-real-maps.spec.js. The pattern is Shovel Command's
// test/no-real-weather.js (11/14/26), pointed at Bootprint's own outside servers.
//
// What a test sees:
//   * a `mapLeaks` fixture, an array of one line per request that asked the network for a map service.
//     It is auto: every test has it, and a test that ends with a line in it FAILS. A test that wants to
//     see a leak clears the array itself (no-real-maps.spec.js does).
// What the suite gets:
//   * every context starts with a default stub that answers a map-service request at once, blank (a test's
//     own route wins, as compass.spec.js's blank tiles do);
//   * the browser cannot resolve the map services' names, so nothing here can reach the real servers;
//   * every browser context, however a test makes it (the page fixture, browser.newContext()), is watched.
const base = require('@playwright/test');

// Every outside service index.html and export.html can ask, by domain; a subdomain counts. Read off
// index.html on 12/18/26 (export.html names none):
//   ancgis.com        Anchorage imagery tiles, lot lines, and the MOA address lookup
//   matsugov.us       Mat-Su imagery and lot lines
//   arcgisonline.com  Esri's worldwide imagery under both
//   arcgis.com        Esri's address lookup (after MOA's, or alone outside Anchorage)
// no-real-maps.spec.js holds this list against every address the two pages name, so a new service
// added to the app cannot slip past it unnoticed.
const BLOCKED = ['ancgis.com', 'matsugov.us', 'arcgisonline.com', 'arcgis.com'];

function isBlocked(href) {
  let host;
  try { host = new URL(href).hostname; } catch (e) { return false; }
  return BLOCKED.some((d) => host === d || host.endsWith('.' + d));
}

// Chromium's resolver refuses these names outright: `*.d` is every subdomain, the bare `d` is the
// domain itself (the wildcard alone does not match it).
const BLOCK_ARG = '--host-resolver-rules=' +
  BLOCKED.map((d) => 'MAP ' + d + ' ~NOTFOUND, MAP *.' + d + ' ~NOTFOUND').join(', ');

// Chromium's own words for a request that went to the network stack and failed there. A route's abort()
// reports ERR_FAILED (or ERR_BLOCKED_BY_CLIENT.* for abort('blockedbyclient')), and a page closing under a
// request reports ERR_ABORTED: none of those is the network.
const NETWORK_ERRORS = /ERR_(NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|CONNECTION_\w+|ADDRESS_\w+|NETWORK_\w+|TIMED_OUT|PROXY_\w+|TUNNEL_\w+|SSL_\w+|CERT_\w+)/;

// `serverAddr` is Response.serverAddr() for a request that finished; `errorText` is Request.failure().errorText
// for one that failed. A request a route answered never connects, so it has no server address.
function reachedNetwork(report) {
  return !!report.serverAddr || NETWORK_ERRORS.test(report.errorText || '');
}

// The open test's list. Events are attributed to the test that is running when they arrive.
let open = null; // { leaks: [], pending: [] }

// A blank, transparent 1 x 1 PNG (68 bytes: the 8-byte signature, IHDR 25, IDAT 23, IEND 12), the same
// one compass.spec.js has used for its snapshot since 10/18/26.
const BLANK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

// An ArcGIS address lookup that found nothing: the shape both geocoders answer in (findAddressCandidates).
const NO_CANDIDATES = '{"candidates":[]}';

// No CORS header on either answer, on purpose: Chromium does not hold a route-fulfilled answer to CORS
// (a probe 12/18/26 read one from about:blank and from file:// with none), and MapLibre draws a tile
// from a fetched blob, which never taints the canvas a snapshot reads back. A hand mutation that
// dropped the header turned nothing red, so it was dead weight.

// The default every context starts with: a map-service request is ANSWERED at once, blank, the same way
// every run. Not refused: a probe on 12/18/26 showed the real servers answer a file:// page (200, CORS
// allowed), and that an aborted tile makes MapLibre log a console error before loadApp() has looked,
// which loadApp() rightly reads as a broken page. So a tile (imagery, lot lines) gets the blank PNG, and
// an address lookup gets "nothing found" (the app then says "No results found"). A test that wants a
// service down, or real-looking answers, routes it itself.
// What it costs: with every tile answered, the map finishes loading in every test, as it does on a phone,
// and the page does its real map-loaded work (layers, the fit, MapLibre drawing in software here). Left
// unanswered the tests ran about twice as fast on 12/18/26, but the map's `load` never fired, so mapReady
// stayed false: a state no phone with a signal is ever in, and compass/snapshot tests need the map loaded.
// Registered first, so it is the last handler asked: a page.route or context.route the test makes later
// answers before it, and route.fallback() lands here.
async function stubMaps(context) {
  await context.route((u) => isBlocked(u.href), (route) => {
    if (/\/findAddressCandidates$/.test(new URL(route.request().url()).pathname)) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: NO_CANDIDATES });
    }
    return route.fulfill({ status: 200, contentType: 'image/png', body: BLANK_PNG });
  });
}

function watch(context) {
  const note = (req, how) => { if (open) open.leaks.push(req.method() + ' ' + req.url() + ' (' + how + ')'); };
  context.on('requestfinished', (req) => {
    if (!isBlocked(req.url())) return;
    const book = open;
    const done = req.response().then((res) => (res ? res.serverAddr() : null)).then((serverAddr) => {
      if (reachedNetwork({ serverAddr }) && book === open) note(req, 'connected to ' + serverAddr.ipAddress);
    }).catch(() => {});
    if (book) book.pending.push(done);
  });
  context.on('requestfailed', (req) => {
    if (!isBlocked(req.url())) return;
    const errorText = (req.failure() || {}).errorText;
    if (reachedNetwork({ errorText })) note(req, errorText);
  });
}

const test = base.test.extend({
  launchOptions: [{ args: [BLOCK_ARG] }, { scope: 'worker', option: true }],

  // Every context comes from browser.newContext (the context fixture, browser.newPage, a test's own call),
  // so it is the one place to put a context's stub and watcher.
  browser: [async ({ browser }, use) => {
    const make = browser.newContext.bind(browser);
    browser.newContext = async (...args) => {
      const context = await make(...args);
      await stubMaps(context);
      watch(context);
      return context;
    };
    await use(browser);
    browser.newContext = make;
  }, { scope: 'worker' }],

  mapLeaks: [async ({}, use) => {
    const book = { leaks: [], pending: [] };
    open = book;
    await use(book.leaks);
    await Promise.all(book.pending);
    open = null;
    if (book.leaks.length) {
      throw new Error('The test reached a map service (' + book.leaks.length + ' request' + (book.leaks.length === 1 ? '' : 's') +
        '). Route it in the test, or let the default stub answer it:\n  ' + book.leaks.join('\n  '));
    }
  }, { auto: true }],
});

module.exports = { test, expect: base.expect, reachedNetwork, isBlocked, BLOCKED, BLOCK_ARG, BLANK_PNG, NO_CANDIDATES };
