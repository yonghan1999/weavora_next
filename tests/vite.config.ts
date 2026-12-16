import { defineConfig } from 'vite'

// Ignore unrelated filesystem changes during Playwright sessions.
export default defineConfig({ server: { hmr: false, watch: null } })
