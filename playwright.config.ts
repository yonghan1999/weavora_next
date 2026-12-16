import { defineConfig } from '@playwright/test'
const port = Number(process.env.WEAVORA_TEST_PORT || 5173)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid test port')
const baseURL = `http://127.0.0.1:${port}`

export default defineConfig({
  testDir: 'tests',
  workers: 1,
  timeout: 45000,
  use: {
    baseURL,
    locale: 'zh-CN',
    viewport: { width: 960, height: 640 },
    launchOptions: {
      executablePath: process.env.CHROMIUM,
      args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
      ],
    },
  },
  webServer: {
    command: `npm run dev -- --strictPort --port ${port} --bypass-lock --config tests/vite.config.ts`,
    url: baseURL,
    reuseExistingServer: !process.env.CI,
  },
})
