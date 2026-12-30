// Scoring: the advertised-but-broken-interface cap (a dead advertised MCP endpoint must not score 95).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { overallScore, scoreCap, BROKEN_INTERFACE_CAP } from '../../src/core/score.mjs';

const layers = [{ id: 'mcp', applicable: true, weight: 1, score: 26 }, { id: 'content', applicable: true, weight: 9, score: 100 }];
const r = (id, status, details) => ({ id, status, details });

test('advertised MCP endpoint that fails caps the overall score', () => {
  const results = [r('mcp.server-card', 'pass'), r('mcp.endpoint', 'fail', { source: 'server card /.well-known/mcp/server-card.json' })];
  assert.equal(scoreCap(results).cap, BROKEN_INTERFACE_CAP);
  assert.equal(scoreCap(results).check, 'mcp.endpoint');
  assert.equal(overallScore(layers, results), BROKEN_INTERFACE_CAP);
});

test('advertised MCP server whose tools/list fails caps the score', () => {
  const results = [r('mcp.server-card', 'pass'), r('mcp.endpoint', 'pass'), r('mcp.tools-list', 'fail')];
  assert.equal(scoreCap(results).check, 'mcp.tools-list');
  assert.equal(overallScore(layers, results), BROKEN_INTERFACE_CAP);
});

test('a merely probed conventional /mcp path does not cap', () => {
  const results = [r('mcp.server-card', 'fail'), r('mcp.endpoint', 'fail', { source: 'conventional /mcp path' })];
  assert.equal(scoreCap(results), null);
  assert.equal(overallScore(layers, results), 93);
});

test('a working advertised MCP endpoint does not cap', () => {
  const results = [r('mcp.server-card', 'pass'), r('mcp.endpoint', 'pass'), r('mcp.tools-list', 'pass')];
  assert.equal(scoreCap(results), null);
  assert.equal(overallScore(layers, results), 93);
  assert.equal(overallScore(layers), 93, 'no results: uncapped weighted score');
});
