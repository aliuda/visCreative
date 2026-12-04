import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// W4 §6.4: the standalone cloud canvas document a website embeds same-origin at /canvas-app/<commit>/.
// Relative base, content-hashed assets/ and fonts/, no source maps and no environment values, so the output is a
// pure function of the source and runs under a CSP of script-src 'self' (no inline script). The output directory
// can be moved with VIS_BROWSER_HOST_OUT_DIR for packaging; it is read here and never reaches the bundle.
const FONT = /\.(?:woff2?|ttf|otf|eot)$/i

export default defineConfig({
  root: 'src/browser-host',
  base: './',
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom'] },
  publicDir: false,
  envDir: false,
  // No variable matches this prefix, so no process environment value can be inlined.
  envPrefix: '__VIS_BROWSER_HOST_NO_ENV__',
  build: {
    outDir: process.env.VIS_BROWSER_HOST_OUT_DIR ?? '../../dist/browser-host',
    emptyOutDir: true,
    sourcemap: false,
    // Inline data URLs would need nothing beyond the CSP, but separate files keep every asset cacheable by hash.
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: asset => asset.names.some(name => FONT.test(name)) ? 'fonts/[name]-[hash][extname]' : 'assets/[name]-[hash][extname]',
      },
    },
  },
})
