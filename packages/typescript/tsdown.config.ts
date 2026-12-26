import { defineConfig } from 'tsdown';

// ESM only. Node.js 22.12 and newer can load it with require() as well, so a CommonJS copy
// would only add a second identity of the error class.
export default defineConfig({
  entry: 'src/index.ts',
  format: 'esm',
  platform: 'node',
  target: 'node22.14',
  dts: { generator: 'tsgo' },
  outExtensions: () => ({ js: '.js', dts: '.d.ts' }),
});
