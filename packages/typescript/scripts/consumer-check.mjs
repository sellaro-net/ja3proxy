import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { artifactPath, assertPackagePolicy, assertReleaseContext, npm, packageDirectory, require, runNode } from './package-tools.mjs';

const release = process.argv.includes('--release');
if (release) assertReleaseContext();
const checksum = (await readFile(`${artifactPath}.sha256`, 'utf8')).split(' ')[0];
assert.equal(createHash('sha256').update(await readFile(artifactPath)).digest('hex'), checksum, 'Packed bytes changed after validation.');
const temporary = await mkdtemp(join(tmpdir(), 'ja3proxy-consumer-'));
try {
  await writeFile(join(temporary, 'package.json'), JSON.stringify({ name: 'ja3proxy-installed-consumer', private: true, type: 'module' }));
  npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', artifactPath], { cwd: temporary });
  const installed = join(temporary, 'node_modules/@sellaro/ja3proxy');
  assertPackagePolicy(JSON.parse(await readFile(join(installed, 'package.json'), 'utf8')), release);
  // TypeScript 7 no longer exports its CLI path; package.json is exported by every major.
  const compiler = join(dirname(require.resolve('typescript/package.json')), 'bin/tsc');
  const typeRoots = dirname(require.resolve('@types/node/package.json'));
  const fixture = await readFile(join(packageDirectory, 'test/consumer-contract.ts'), 'utf8');
  // CommonJS can load the ESM package with require(); TypeScript allows that with NodeNext.
  for (const [extension, resolutions] of [['mts', ['Node16', 'NodeNext']], ['cts', ['NodeNext']]]) {
    const filename = `consumer.${extension}`;
    await writeFile(join(temporary, filename), fixture);
    for (const resolution of resolutions) {
      for (const libraries of ['ES2023,ESNext.Disposable', 'ES2023,DOM,DOM.Iterable,ESNext.Disposable']) {
        runNode(compiler, [filename, '--noEmit', '--strict', '--exactOptionalPropertyTypes', '--noUncheckedIndexedAccess', '--target', 'ES2022', '--lib', libraries, '--types', 'node', '--module', resolution, '--moduleResolution', resolution, '--typeRoots', dirname(typeRoots)], { cwd: temporary });
      }
    }
  }
  runNode(compiler, ['consumer.mts', '--noEmit', '--strict', '--target', 'ES2022', '--lib', 'ES2023,DOM,DOM.Iterable,ESNext.Disposable', '--module', 'ESNext', '--moduleResolution', 'Bundler', '--typeRoots', dirname(typeRoots)], { cwd: temporary });
  // Both module systems must get the same classes, and nothing beyond the entry point.
  await writeFile(join(temporary, 'consumer.cjs'), "module.exports = require('@sellaro/ja3proxy');\n");
  await writeFile(join(temporary, 'consumer.mjs'), `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as sdk from '@sellaro/ja3proxy';
import required from './consumer.cjs';

assert.deepEqual(Object.keys(sdk).sort(), ['Ja3ProxyError', 'createClient', 'exchangeOf', 'headerPairsOf']);
assert.equal(required.Ja3ProxyError, sdk.Ja3ProxyError);
assert.throws(() => createRequire(import.meta.url)('@sellaro/ja3proxy/dist/index.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
const client = sdk.createClient({ url: 'http://127.0.0.1:9', token: 'consumer-token' });
await assert.rejects(client.capabilities(), error => error instanceof sdk.Ja3ProxyError && error.source === 'service');
await client.close();
`);
  const unrelated = join(temporary, 'unrelated-working-directory');
  await mkdir(unrelated);
  runNode(join(temporary, 'consumer.mjs'), [], { cwd: unrelated, timeout: 30_000 });
  if (process.argv.includes('--interop')) {
    for (const file of ['interop-smoke.mjs', 'interop-origin.mjs']) {
      await cp(join(packageDirectory, 'scripts', file), join(temporary, file));
    }
    runNode(join(temporary, 'interop-smoke.mjs'), [], { cwd: unrelated, timeout: 120_000 });
  }
  console.log('The installed package passed its type, ESM and require() checks.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
