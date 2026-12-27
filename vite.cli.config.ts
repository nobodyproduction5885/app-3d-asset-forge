import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    outDir: 'dist-cli',
    emptyOutDir: true,
    copyPublicDir: false,
    sourcemap: true,
    minify: false,
    target: 'node24',
    ssr: 'src/cli.ts',
    rolldownOptions: {
      output: {
        entryFileNames: 'asset-forge.mjs',
        banner: '#!/usr/bin/env node'
      }
    }
  }
});
