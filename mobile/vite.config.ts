import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'autoUpdate',
      injectManifest: {
        injectionPoint: undefined,
      },
      includeAssets: [
        'icon.svg',
        'icon-maskable.svg',
        'apple-touch-icon.png',
        'icon-192.png',
        'icon-512.png',
        'icon-maskable-512.png',
      ],
      manifest: {
        name: 'جسر — ربط الجوال بالكمبيوتر',
        short_name: 'جسر',
        description: 'التحكم بالكمبيوتر عن بعد ونقل الملفات وتنظيم المهام والمساعد الذكي',
        lang: 'ar',
        dir: 'rtl',
        start_url: '/',
        display: 'standalone',
        background_color: '#071B36',
        theme_color: '#0A84FF',
        icons: [
          {
            src: '/icon-192.png?v=jisr2026',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icon-512.png?v=jisr2026',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icon-maskable-512.png?v=jisr2026',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
          {
            src: '/icon.svg?v=jisr2026',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any',
          },
        ],
      },
    }),
  ],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:3456', changeOrigin: true },
      '/ws': { target: 'ws://127.0.0.1:3456', ws: true },
      '/webhooks': { target: 'http://127.0.0.1:3456', changeOrigin: true },
      '/dev': { target: 'http://127.0.0.1:3456', changeOrigin: true },
    },
  },
});
