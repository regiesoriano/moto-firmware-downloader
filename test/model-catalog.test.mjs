import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Exercise the actual CLI in a subprocess with a mocked API and isolated state.
// No account credentials or network requests are used.
const cli = fileURLToPath(new URL('../mfd-cli.mjs', import.meta.url));
const preload = `
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const scenario = process.env.MFD_TEST_SCENARIO;
const rom = (name, publishDate) => ({romResource: {name, publishDate, uri: 'example.invalid/' + name}});
global.fetch = async (url, init) => {
  const { dparams } = JSON.parse(init.body);
  const ok = content => new Response(JSON.stringify({code: '0000', content}));
  if (url.endsWith('/common/rsa.jhtml')) {
    const {publicKey} = generateKeyPairSync('rsa', {modulusLength: 2048, publicKeyEncoding: {type: 'spki', format: 'der'}, privateKeyEncoding: {type: 'pkcs8', format: 'pem'}});
    return new Response(JSON.stringify({code: '0000', desc: publicKey.toString('base64')}));
  }
  assert.equal(init.headers.Authorization, 'test-token');
  assert.ok(init.headers['X-Device-Fingerprint']);
  if (url.endsWith('/getModelNames.jhtml')) {
    assert.deepEqual(dparams, {});
    if (scenario === 'auth') return new Response(JSON.stringify({code: '1001'}), {status: 401});
    return ok([{modelName: 'TB390FU', marketName: 'Lenovo Idea Tab Pro Gen 2'}]);
  }
  assert.ok(url.endsWith('/getResource.jhtml'), 'Unexpected endpoint: ' + url);
  assert.equal(dparams.modelName, 'TB390FU');
  assert.equal(dparams.marketName, 'Lenovo Idea Tab Pro Gen 2');
  assert.equal(dparams.imei, undefined);
  assert.equal(dparams.serialno, undefined);
  if (scenario === 'empty') return ok([]);
  if (scenario === 'direct') {
    assert.deepEqual(Object.keys(dparams).sort(), ['marketName','modelName']);
    return ok([rom('TB390FU_18.0.10.428.zip','2026-11-25 15:56:08')]);
  }
  if (!dparams.softwareVersion) return ok([{paramProperty: {property: 'softwareVersion'}, paramValues: ['old', 'new', 'new']}]);
  if (scenario === 'partial' && dparams.softwareVersion === 'old') return new Response(JSON.stringify({code:'0001',desc:'Parameters lack'}));
  assert.ok(['old','new'].includes(dparams.softwareVersion));
  return ok([dparams.softwareVersion === 'new' ? rom('new.zip','2026-11-25') : rom('old.zip','2026-05-18')]);
};
`;

function run(args, scenario = 'direct', token = 'test-token') {
  const dir = mkdtempSync(join(tmpdir(), 'mfd-model-test-'));
  try {
    const hook = join(dir, 'mock.cjs');
    writeFileSync(hook, preload);
    const env = {...process.env, HOME: dir, USERPROFILE: dir, MFD_JWT: token, MFD_TEST_SCENARIO: scenario};
    for (const key of ['HTTPS_PROXY','https_proxy','HTTP_PROXY','http_proxy','NODE_OPTIONS']) delete env[key];
    const result = spawnSync(process.execPath, ['--require', hook, cli, ...args], {env, encoding:'utf8', timeout: 15000});
    assert.ifError(result.error);
    return result;
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
}

test('model: returns direct ROM with only model and market name', () => {
  const result = run(['model','tb390fu']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Lenovo Idea Tab Pro Gen 2/);
  assert.match(result.stdout, /https:\/\/example\.invalid\/TB390FU_18\.0\.10\.428\.zip/);
});

test('model: follows server choices, deduplicates and sorts newest first in JSON', () => {
  const result = run(['model','TB390FU','--json'], 'choices');
  assert.equal(result.status, 0, result.stderr);
  const builds = JSON.parse(result.stdout);
  assert.deepEqual(builds.map(b => b.romResource.name), ['new.zip','old.zip']);
  assert.equal(builds[0].selectedParameters.softwareVersion, 'new');
  assert.match(result.stderr, /Server choices for softwareVersion/);
});

test('model: reports partial failures without discarding successful branches', () => {
  const result = run(['model','TB390FU','--json'], 'partial');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).length, 1);
  assert.match(result.stderr, /Some branches failed/);
});

test('model: rejects missing model, empty response and expired session', () => {
  for (const [args, scenario, expected] of [
    [['model','UNKNOWN'], 'direct', /Model not present/],
    [['model','TB390FU'], 'empty', /No ROM returned/],
    [['model','TB390FU'], 'auth', /Session expired/],
    [['model'], 'direct', /Usage: mfd model/],
    [['model','TB390FU','--download'], 'direct', /Usage: mfd model/]
  ]) {
    const result = run(args, scenario);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
  }
});

test('model: requires an authenticated session and is documented in help', () => {
  const missing = run(['model','TB390FU'], 'direct', '');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No active session/);
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /mfd model <Model>/);
});
