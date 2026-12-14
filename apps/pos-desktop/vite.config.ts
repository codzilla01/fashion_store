import { defineConfig } from 'vite';

// The app is served to the user through a sandbox proxy: a host like
// `<port>-<id>.e2b.app` that is not `localhost`. Vite refuses unknown hosts by
// default, and the preview must also be allowed to sit in an iframe, so both
// are set explicitly here instead of being discovered at demo time.
export default defineConfig({
  clearScreen: false,
  esbuild: { jsx: 'automatic' },
  server: {
    host: '0.0.0.0',
    port: 1420,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] },
    allowedHosts: true,
    // Without this the proxy's framing is refused and the preview stays blank.
    headers: { 'X-Frame-Options': 'ALLOWALL' },
  },
  preview: {
    host: '0.0.0.0',
    port: 1421,
    strictPort: true,
    allowedHosts: true,
    headers: { 'X-Frame-Options': 'ALLOWALL' },
  },
});
