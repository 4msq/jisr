import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(__dirname, 'src/renderer'),
  base: './',
  plugins: [react()],
  build: {
    outDir: path.join(__dirname, 'dist/renderer'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        app: path.join(__dirname, 'src/renderer/app/index.html'),
        'rtc-host': path.join(__dirname, 'src/renderer/rtc-host/index.html'),
        indicator: path.join(__dirname, 'src/renderer/indicator/index.html'),
        'test-target': path.join(__dirname, 'src/renderer/test-target/index.html'),
      },
    },
  },
  server: {
    port: 5174,
  },
});
