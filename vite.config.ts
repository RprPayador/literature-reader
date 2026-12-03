import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';
import path from 'node:path';

function stripNonWoff2KatexFonts(): Plugin {
  return {
    name: 'strip-non-woff2-katex-fonts',
    enforce: 'pre',
    transform(code, id) {
      if (id.replace(/\\/g, '/').endsWith('katex/dist/katex.min.css')) {
        return {
          code: code.replace(/,url\([^)]+\.(?:woff|ttf)\) format\("[^"]+"\)/g, ''),
          map: null,
        };
      }
      return null;
    },
  };
}

export default defineConfig(({ mode }) => {
  const nativeHost = mode === 'native';
  return {
    root: path.resolve(__dirname, 'web'),
    base: nativeHost ? './' : '/',
    plugins: [stripNonWoff2KatexFonts(), react(), ...(!nativeHost ? [viteSingleFile()] : [])],
    build: {
      outDir: path.resolve(__dirname, nativeHost ? 'dist-host-ui' : 'dist-ui'),
      emptyOutDir: true,
      target: 'es2022',
      assetsInlineLimit: nativeHost ? 0 : 100_000_000,
      cssCodeSplit: false,
      rollupOptions: {
        input: path.resolve(__dirname, 'web/viewer.html'),
        output: {
          inlineDynamicImports: !nativeHost,
        },
      },
    },
  };
});
