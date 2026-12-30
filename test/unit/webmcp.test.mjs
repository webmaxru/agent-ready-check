import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mockSite, html, text } from '../helpers/mock-site.mjs';
import { decodeOriginTrial, lintDeclarative, lintSchema, scanWebmcpScript, WEBMCP_API_NOTE } from '../../src/checks/webmcp.mjs';
import { mergeWebmcpTools } from '../../src/browser/collect.mjs';
import { readFileSync } from 'node:fs';
import { parseDocument } from '../../src/core/html.mjs';

const page = (body, head = '') => html(`<!doctype html><html lang="en"><head><title>T</title>${head}</head><body><main>${body}</main></body></html>`);
const tool = (o) => ({ name: 'get_cabin', description: 'Get one cabin by its slug, with price and photos.', inputSchema: { type: 'object', properties: { cabin: { type: 'string', description: 'Cabin slug' } }, required: ['cabin'] }, annotations: { readOnlyHint: true }, source: 'imperative', ...o });
const bd = (tools, extra = {}) => ({ ok: true, renderedHtml: extra.renderedHtml || '', webmcp: { supported: true, tools, error: null }, ...extra });
const run = (id, routes, browserData = null) => mockSite(routes, { browserData }).run(id);

// A real Chrome origin-trial token layout: version byte, 64-byte signature, 4-byte length, JSON payload.
function token(payload) {
  const json = JSON.stringify(payload);
  const bytes = [3, ...new Array(64).fill(7), (json.length >>> 24) & 255, (json.length >>> 16) & 255, (json.length >>> 8) & 255, json.length & 255, ...[...json].map((c) => c.charCodeAt(0))];
  return btoa(String.fromCharCode(...bytes));
}

test('webmcp.tools: static fallback passes on a declarative form (isitagentready rule)', async () => {
  const r = await run('webmcp.tools', { '/': page('<form toolname="search_x" tooldescription="Search x by keyword"><input name="q"></form>') });
  assert.equal(r.status, 'pass');
  assert.equal(r.compat.status, 'pass');
});

test('webmcp.tools: static fallback finds registerTool in a same-origin script', async () => {
  const r = await run('webmcp.tools', { '/': page('<script src="/app.js"></script>'), '/app.js': text("document.modelContext.registerTool({ name: 'a', inputSchema: {} })", { 'content-type': 'text/javascript' }) });
  assert.equal(r.status, 'pass');
  assert.equal(r.details.staticScripts.length, 1);
});

test('webmcp.tools: fails without tools, compat fail', async () => {
  const r = await run('webmcp.tools', { '/': page('<p>Hello</p>') });
  assert.equal(r.status, 'fail');
  assert.equal(r.compat.status, 'fail');
});

test('webmcp.tools: browser tools pass; source code without registration warns', async () => {
  const ok = await run('webmcp.tools', { '/': page('<p>x</p>') }, bd([tool()]));
  assert.equal(ok.status, 'pass');
  assert.match(ok.message, /1 imperative/);
  const broken = await run('webmcp.tools', { '/': page('<script>document.modelContext.registerTool({name:"x"})</script>') }, bd([]));
  assert.equal(broken.status, 'warn');
  assert.equal(broken.compat.status, 'pass');
});

test('webmcp.form-coverage: pass, partial warn, none fail; login forms are not counted', async () => {
  const covered = '<form toolname="a_b" tooldescription="Do a thing for b"><input name="q"></form>';
  const bare = '<form action="/c"><input name="c"></form>';
  const login = '<form action="/login"><input name="u"><input type="password" name="p"></form>';
  assert.equal((await run('webmcp.form-coverage', { '/': page(covered + login) })).status, 'pass');
  assert.equal((await run('webmcp.form-coverage', { '/': page(covered + bare) })).status, 'warn');
  assert.equal((await run('webmcp.form-coverage', { '/': page(bare) })).status, 'fail');
  assert.equal((await run('webmcp.form-coverage', { '/': page(login) })).status, 'neutral');
});

test('webmcp.schema-validity: Lighthouse 0 / 0.5 / 1', async () => {
  const clean = '<form toolname="find_booking" tooldescription="Find a booking by reference"><label>Ref <input name="ref" required></label><input name="note" toolparamdescription="Optional note"></form>';
  const warnOnly = '<form toolname="find_booking" tooldescription="Find a booking by reference"><input name="note"></form>';
  const error = '<form tooldescription="No name here"><input required></form>';
  const a = await run('webmcp.schema-validity', { '/': page(clean) });
  assert.equal(a.status, 'pass'); assert.equal(a.details.lighthouseScore, 1);
  const b = await run('webmcp.schema-validity', { '/': page(warnOnly) });
  assert.equal(b.status, 'warn'); assert.equal(b.details.lighthouseScore, 0.5);
  const c = await run('webmcp.schema-validity', { '/': page(error) });
  assert.equal(c.status, 'fail'); assert.equal(c.details.lighthouseScore, 0);
  assert.deepEqual(c.details.errors.map((e) => e.rule).sort(), ['missing-toolname', 'required-field-unnamed']);
  assert.equal((await run('webmcp.schema-validity', { '/': page('<form><input name="x"></form>') })).status, 'neutral');
});

test('lintDeclarative flags duplicate and badly formed tool names', () => {
  const doc = parseDocument('<form toolname="a b" tooldescription="x"></form><form toolname="dup" tooldescription="x"></form><form toolname="dup" tooldescription="y"></form>');
  const rules = lintDeclarative(doc).errors.map((e) => e.rule);
  assert.ok(rules.includes('toolname-pattern'));
  assert.ok(rules.includes('duplicate-toolname'));
});

test('webmcp.tool-schemas: valid passes, required outside properties fails, undescribed warns, no tools neutral', async () => {
  const r = { '/': page('<p>x</p>') };
  assert.equal((await run('webmcp.tool-schemas', r, bd([tool()]))).status, 'pass');
  assert.equal((await run('webmcp.tool-schemas', r, bd([tool({ inputSchema: { type: 'object', properties: {}, required: ['x'] } })]))).status, 'fail');
  assert.equal((await run('webmcp.tool-schemas', r, bd([tool({ inputSchema: { type: 'object', properties: { x: { type: 'string' } } } })]))).status, 'warn');
  assert.equal((await run('webmcp.tool-schemas', r, bd([tool({ source: 'declarative' })]))).status, 'neutral');
  assert.equal(lintSchema({ inputSchema: { type: 'array' } }).errors.length, 1);
});

test('webmcp.tool-count: Lighthouse warns above 40', async () => {
  const r = { '/': page('<p>x</p>') };
  assert.equal((await run('webmcp.tool-count', r, bd([tool()]))).status, 'pass');
  const many = Array.from({ length: 41 }, (_, i) => tool({ name: `get_${i}` }));
  assert.equal((await run('webmcp.tool-count', r, bd(many))).status, 'warn');
  assert.equal((await run('webmcp.tool-count', r, bd([]))).status, 'neutral');
});

test('webmcp.descriptions: verb-first, length and duplicates', async () => {
  const r = { '/': page('<p>x</p>') };
  assert.equal((await run('webmcp.descriptions', r, bd([tool()]))).status, 'pass');
  const dup = [tool({ name: 'a_x' }), tool({ name: 'b_x' })];
  assert.equal((await run('webmcp.descriptions', r, bd(dup))).status, 'warn');
  const noVerb = await run('webmcp.descriptions', r, bd([tool({ description: 'This tool is for cabins and their details.' })]));
  assert.equal(noVerb.status, 'warn');
  assert.equal((await run('webmcp.descriptions', r, bd([tool({ description: 'Get' }), tool({ name: 'b', description: '' })]))).status, 'fail');
  // static fallback: declarative forms in the server HTML
  const s = await run('webmcp.descriptions', { '/': page('<form toolname="search_x" tooldescription="Searches the catalogue for products by keyword."><input name="q"></form>') });
  assert.equal(s.status, 'pass');
});

test('webmcp.annotations: write tool marked read-only fails, read tool without hint warns', async () => {
  const r = { '/': page('<p>x</p>') };
  assert.equal((await run('webmcp.annotations', r, bd([tool(), tool({ name: 'book_cabin', annotations: { readOnlyHint: false } })]))).status, 'pass');
  assert.equal((await run('webmcp.annotations', r, bd([tool({ name: 'cancel_booking', annotations: { readOnlyHint: true } })]))).status, 'fail');
  assert.equal((await run('webmcp.annotations', r, bd([tool({ name: 'search_cabins', annotations: { readOnlyHint: false } })]))).status, 'warn');
  assert.equal((await run('webmcp.annotations', r, bd([]))).status, 'neutral');
});

test('webmcp.origin-trial: decodes the token and checks feature, origin and expiry', async () => {
  const future = Math.floor(Date.now() / 1000) + 86400 * 30;
  const good = token({ origin: 'https://example.com:443', feature: 'WebMCP', expiry: future });
  assert.equal(decodeOriginTrial(good).feature, 'WebMCP');
  const form = '<form toolname="a_b" tooldescription="Do a thing"><input name="q"></form>';
  assert.equal((await run('webmcp.origin-trial', { '/': page(form, `<meta http-equiv="origin-trial" content="${good}">`) })).status, 'pass');
  const expired = token({ origin: 'https://example.com:443', feature: 'WebMCP', expiry: 1_000_000 });
  assert.equal((await run('webmcp.origin-trial', { '/': html(`<html><body>${form}</body></html>`, { 'origin-trial': expired }) })).status, 'warn');
  const other = token({ origin: 'https://other.example:443', feature: 'WebMCP', expiry: future });
  assert.equal((await run('webmcp.origin-trial', { '/': page(form, `<meta http-equiv="Origin-Trial" content="${other}">`) })).status, 'warn');
  assert.equal((await run('webmcp.origin-trial', { '/': page(form) })).status, 'info');
  assert.equal((await run('webmcp.origin-trial', { '/': page('<p>x</p>') })).status, 'neutral');
});


const specifiedTool = (o = {}) => tool({
  api: 'toolManager', apis: ['toolManager'], naturalLanguageProperties: true, hasExecute: true,
  outputSchema: { type: 'object', properties: { name: { type: 'string' } } },
  annotations: { effectHint: 'none', outputTrustHint: 'trusted' }, ...o,
});
const bdSurfaces = (tools, surfaces) => ({ ok: true, renderedHtml: '', webmcp: { supported: surfaces.modelContext || surfaces.toolManager, surfaces, tools, error: null } });

test('scanWebmcpScript: specified, current, transition and consumer-only usage', () => {
  const spec = scanWebmcpScript("await window.toolManager.registerTool({ name: 'get_x', execute, naturalLanguageProperties: { description: 'Get x', inputSchema: {}, outputSchema: {} } })");
  assert.deepEqual([spec.registers, spec.api, spec.naturalLanguageProperties], [true, 'toolManager', true]);
  const cur = scanWebmcpScript("document.modelContext.registerTool({ name: 'get_x', description: 'Get x', inputSchema: {}, execute })");
  assert.deepEqual([cur.registers, cur.api, cur.naturalLanguageProperties], [true, 'modelContext', false]);
  const both = scanWebmcpScript("if (window.toolManager) window.toolManager.registerTool(t); else document.modelContext.registerTool(u);");
  assert.equal(both.api, 'both');
  const consumer = scanWebmcpScript('const src = new ToolSource(iframe.contentWindow); const [tool] = src.tools; await tool.execute({ q: 1 });');
  assert.deepEqual([consumer.registers, consumer.toolSource, consumer.toolExecute], [false, true, true]);
  assert.equal(scanWebmcpScript('console.log("hello")').registers, false);
  assert.match(WEBMCP_API_NOTE, /one evolving specification/);
  assert.doesNotMatch(WEBMCP_API_NOTE, /two shapes|dual/i);
});

test('webmcp.tools: static specified registration passes and names the surface + fallback', async () => {
  const js = "window.toolManager.registerTool({ name: 'get_product', execute, naturalLanguageProperties: { description: 'Get one product', inputSchema: {}, outputSchema: {} } })";
  const r = await run('webmcp.tools', { '/': page(`<script>${js}</script>`) });
  assert.equal(r.status, 'pass');
  assert.match(r.message, /specified window\.toolManager/);
  assert.match(r.message, /document\.modelContext fallback/);
  assert.equal(r.details.api.toolManager, true);
  assert.match(r.details.apiNote, /naturalLanguageProperties/);
  assert.match(r.details.apiNote, /tool\.execute\(input\)/);
});

test('webmcp.tools: static current registration passes with the migration path, not a failure', async () => {
  const r = await run('webmcp.tools', { '/': page('<script>document.modelContext.registerTool({ name: "get_x", description: "Get x", inputSchema: {}, execute })</script>') });
  assert.equal(r.status, 'pass');
  assert.match(r.message, /current origin-trial document\.modelContext/);
  assert.match(r.message, /migration to the specified window\.toolManager/);
  assert.equal(r.compat.status, 'pass');
});

test('webmcp.tools: specified registration without naturalLanguageProperties warns (agent cannot see it)', async () => {
  const r = await run('webmcp.tools', { '/': page('<script>window.toolManager.registerTool({ name: "get_x", execute })</script>') });
  assert.equal(r.status, 'warn');
  assert.match(r.message, /no naturalLanguageProperties/);
  assert.match(r.message, /browser agent cannot see/);
});

test('webmcp.tools: ToolSource/tool.execute consumer use alone does not count as exposing tools', async () => {
  const r = await run('webmcp.tools', { '/': page('<script>const s = new ToolSource(window); s.tools[0].execute({});</script>') });
  assert.equal(r.status, 'fail');
  assert.equal(r.compat.status, 'fail');
  assert.match(r.message, /consumer side \(ToolSource\/tool\.execute\)/);
  assert.equal(r.details.api.toolExecute, true);
});

test('webmcp.tools: browser specified tools pass; no-naturalLanguageProperties tools warn', async () => {
  const r = { '/': page('<p>x</p>') };
  const ok = await run('webmcp.tools', r, bdSurfaces([specifiedTool()], { modelContext: false, toolManager: true, toolSource: true }));
  assert.equal(ok.status, 'pass');
  assert.match(ok.message, /specified window\.toolManager/);
  assert.equal(ok.details.tools[0].hasExecute, true);
  const hidden = await run('webmcp.tools', r, bdSurfaces([specifiedTool({ description: null, inputSchema: null, outputSchema: null, naturalLanguageProperties: false })], { modelContext: false, toolManager: true, toolSource: true }));
  assert.equal(hidden.status, 'warn');
  assert.match(hidden.message, /no naturalLanguageProperties/);
});

test('webmcp.tools: page on one surface, browser exposing the other, warns with the fallback fix', async () => {
  const r = await run('webmcp.tools', { '/': page('<script>document.modelContext.registerTool({ name: "get_x", description: "Get x", inputSchema: {}, execute })</script>') },
    bdSurfaces([], { modelContext: false, toolManager: true, toolSource: true }));
  assert.equal(r.status, 'warn');
  assert.match(r.message, /other surface of the same evolving spec/);
});

test('mergeWebmcpTools: same tool on both surfaces is counted once, specified fields win', () => {
  const merged = mergeWebmcpTools(
    [{ name: 'get_x', description: 'Get x', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }, { name: 'only_current', description: 'Get y' }],
    [{ name: 'get_x', description: 'Get x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, annotations: { effectHint: 'none' }, naturalLanguageProperties: true, hasExecute: true }],
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0].apis, ['modelContext', 'toolManager']);
  assert.equal(merged[0].api, 'toolManager');
  assert.equal(merged[0].hasExecute, true);
  assert.equal(merged[1].api, 'modelContext');
});

test('webmcp.tool-schemas + annotations + descriptions understand the specified surface', async () => {
  const r = { '/': page('<p>x</p>') };
  const surfaces = { modelContext: false, toolManager: true, toolSource: true };
  assert.equal((await run('webmcp.tool-schemas', r, bdSurfaces([specifiedTool()], surfaces))).status, 'pass');
  const noOutput = await run('webmcp.tool-schemas', r, bdSurfaces([specifiedTool({ outputSchema: null })], surfaces));
  assert.equal(noOutput.status, 'warn');
  assert.match(noOutput.message, /outputSchema/);
  // Nested naturalLanguageProperties shape (not flattened by the collector) is understood too.
  assert.equal(lintSchema({ name: 'get_x', naturalLanguageProperties: { description: 'Get x', inputSchema: { type: 'object', properties: {} }, outputSchema: { type: 'object' } } }).warnings.length, 0);
  assert.equal((await run('webmcp.annotations', r, bdSurfaces([specifiedTool(), specifiedTool({ name: 'book_cabin', annotations: { effectHint: 'consequential' } })], surfaces))).status, 'pass');
  assert.equal((await run('webmcp.annotations', r, bdSurfaces([specifiedTool({ name: 'cancel_booking' })], surfaces))).status, 'fail');
  assert.equal((await run('webmcp.annotations', r, bdSurfaces([specifiedTool({ name: 'search_cabins', annotations: { effectHint: 'modifies' } })], surfaces))).status, 'warn');
  const noNlp = await run('webmcp.descriptions', r, bdSurfaces([specifiedTool({ description: null, naturalLanguageProperties: false })], surfaces));
  assert.equal(noNlp.status, 'fail');
  assert.match(noNlp.message, /naturalLanguageProperties/);
});

test('catalog webmcp entries describe one evolving spec with both surfaces', () => {
  const catalog = JSON.parse(readFileSync(new URL('../../src/catalog.json', import.meta.url), 'utf8'));
  assert.match(catalog.standards.webmcp.status, /one evolving specification/);
  assert.match(catalog.standards.webmcp.status, /window\.toolManager/);
  assert.match(catalog.standards.webmcp.status, /Google Chrome and Microsoft Edge/);
  const tools = catalog.checks.find((c) => c.id === 'webmcp.tools');
  assert.match(tools.test, /ToolSource\(window\)\.tools/);
  assert.match(tools.test, /migration path/);
  for (const c of catalog.checks.filter((c) => c.layer === 'webmcp')) assert.doesNotMatch(JSON.stringify(c), /two shapes|dual-shape/i);
});
