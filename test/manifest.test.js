import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');
const exists = async (path) => Boolean(await stat(fileURLToPath(new URL(path, root))));

test('bundle exposes only the documented named apply entry and compatible DSH range', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.name, 'dsh-bot-core');
  assert.equal(pkg.version, '0.3.5');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines.dsh, '^0.4.0-alpha.1');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
  assert.equal(pkg.exports['./icon'], './icon.svg');
  const entry = await import('../index.js');
  assert.equal(typeof entry.apply, 'function');
  assert.equal('default' in entry, false);
  assert.deepEqual(entry.inject, ['tools', 'systemPrompt']);
});

test('bundle ships a neutral inert patch plus bilingual metadata, detail and bounded icon', async () => {
  const patch = await read('cordis.patch.yml');
  assert.match(patch, /id: dsh-bot-core/);
  assert.match(patch, /config: \{\}/);
  assert.doesNotMatch(patch, /dsh-im|dsh-skill-evolve|apiKey/i);
  for (const locale of ['en', 'zh']) {
    const meta = JSON.parse(await read(`locale/${locale}.json`)).meta;
    assert.ok(meta.title.length > 0 && meta.description.length > 0);
    assert.equal(meta.detail, 'docs/DETAIL.md');
    assert.equal(await exists(meta.detail), true);
  }
  const svg = await read('icon.svg');
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="36" height="36" viewBox="0 0 36 36"/);
  assert.doesNotMatch(svg, /<script|<style|<image|<foreignObject|on\w+=/i);
  assert.ok(Buffer.byteLength(svg) <= 256 * 1024);
  assert.ok(Buffer.byteLength(await read('docs/DETAIL.md')) <= 1024 * 1024);
  const pkg = JSON.parse(await read('package.json'));
  for (const required of ['index.js', 'src', 'cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg']) {
    assert.ok(pkg.files.includes(required), `packed files must include ${required}`);
  }
});
