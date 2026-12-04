import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

describe('mobile PWA static serving', () => {
  it('serves assets built after startup and 404s missing assets instead of returning index.html', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jisr-static-test-'));
    const distDir = path.join(tmpDir, 'dist');
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>jisr</title>');
    const config = loadConfig({
      port: 0,
      databasePath: path.join(tmpDir, 'test.sqlite'),
      mobileDistDir: distDir,
      publicUrl: 'http://127.0.0.1:3456',
      callProvider: 'mock',
      devSelfSigned: false,
      turnUrls: [],
    });
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    try {
      // Simulates a mobile rebuild while the server keeps running.
      fs.writeFileSync(path.join(distDir, 'assets', 'index-NEW.js'), 'console.log(1)');

      const fresh = await ctx.app.inject({ method: 'GET', url: '/assets/index-NEW.js' });
      expect(fresh.statusCode).toBe(200);
      expect(fresh.headers['content-type']).toContain('javascript');

      const missing = await ctx.app.inject({ method: 'GET', url: '/assets/gone.js' });
      expect(missing.statusCode).toBe(404);

      const spa = await ctx.app.inject({ method: 'GET', url: '/settings' });
      expect(spa.statusCode).toBe(200);
      expect(spa.headers['content-type']).toContain('text/html');

      const health = await ctx.app.inject({ method: 'GET', url: '/api/health' });
      expect(health.statusCode).toBe(200);
    } finally {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
