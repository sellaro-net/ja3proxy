import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'json-schema-to-typescript';

// Turn the schemas exported by the Rust service into one file of TypeScript types.
// Runtime checks are written by hand in src/wire.ts; contracts/fixtures.test.mjs holds
// them against values serialized by the service.
const check = process.argv.includes('--check');
assert.ok(process.argv.slice(2).every(flag => flag === '--check'), 'The only option is --check.');
const contracts = fileURLToPath(new URL('../../../contracts/', import.meta.url));
const target = fileURLToPath(new URL('../src/generated/wire.ts', import.meta.url));
const json = async path => JSON.parse(await readFile(resolve(contracts, path), 'utf8'));

// The same type may be closed in a request and open in a response. That difference is
// about parsing and does not exist in TypeScript.
function withoutOpenness(schema) {
  if (Array.isArray(schema)) return schema.map(withoutOpenness);
  if (schema === null || typeof schema !== 'object') return schema;
  return Object.fromEntries(Object.entries(schema)
    .filter(([key, value]) => key !== 'additionalProperties' || typeof value === 'object')
    .map(([key, value]) => [key, withoutOpenness(value)]));
}

const definitions = {};
const { contracts: entries } = await json('manifest.json');
for (const { typeName, schema: path } of entries) {
  const { $id, $schema, title, definitions: nested = {}, ...root } = withoutOpenness(await json(path));
  for (const [name, schema] of Object.entries({ ...nested, [typeName]: root })) {
    if (definitions[name]) assert.deepEqual(schema, definitions[name], `Two contracts disagree about ${name}.`);
    definitions[name] = schema;
  }
}
const names = Object.keys(definitions).sort();
const compiled = await compile({
  $schema: 'http://json-schema.org/draft-07/schema#', title: 'Wire', type: 'object',
  properties: Object.fromEntries(names.map(name => [name, { $ref: `#/definitions/${name}` }])),
  definitions,
}, 'Wire', {
  bannerComment: '// Generated from the Rust service schemas. Run contracts:generate; do not edit.',
  additionalProperties: false, unknownAny: true, cwd: contracts, style: { singleQuote: true },
});
const expected = compiled
  .replace(/ \*\n \* This interface was referenced by `Wire`'s JSON-Schema\n \* via the `definition` "\w+"\.\n/g, '')
  .replace(/\/\*\*\n \* This interface was referenced by `Wire`'s JSON-Schema\n \* via the `definition` "\w+"\.\n \*\/\n/g, '')
  .replace(/export interface Wire \{[^}]*\}\n/, '');
assert.ok(!expected.includes('was referenced by'), 'The type generator changed its comments.');
for (const name of names) assert.match(expected, new RegExp(`export (?:type|interface) ${name}\\b`), `Missing type ${name}.`);

if (check) {
  assert.equal(await readFile(target, 'utf8'), expected, 'Generated types are outdated; run contracts:generate.');
} else {
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, expected);
}
console.log(`${names.length} wire types ${check ? 'checked' : 'written'}.`);
