import { defineConfig } from 'tsup';

export default defineConfig([
  // npm consumers (bundlers): Faro stays a dependency, deduped by the app's bundler
  { entry: { index: 'src/index.ts' }, format: ['esm', 'cjs'], platform: 'browser', dts: true, sourcemap: true, clean: true, target: 'es2020' },
  // <script> consumers: one self-contained file, global window.ObsRum (Faro bundled in)
  {
    entry: { 'rum-web': 'src/index.ts' }, format: ['iife'], platform: 'browser', globalName: 'ObsRum', minify: true, sourcemap: true,
    target: 'es2020', noExternal: [/.*/], outExtension: () => ({ js: '.iife.js' }),
  },
]);
