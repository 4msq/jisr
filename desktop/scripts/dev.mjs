import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const isWin = process.platform === 'win32';
const npm = isWin ? 'npm.cmd' : 'npm';

// Build main & preload first, then start Vite + Electron
const buildMain = spawn(npm, ['run', 'build:main'], { cwd: desktopRoot, stdio: 'inherit', shell: isWin });
buildMain.on('exit', (code) => {
  if (code !== 0) process.exit(code ?? 1);
  const vite = spawn(isWin ? 'npx.cmd' : 'npx', ['vite', '--port', '5174'], {
    cwd: desktopRoot,
    stdio: 'inherit',
    shell: isWin,
  });
  setTimeout(() => {
    const elec = spawn(isWin ? 'npx.cmd' : 'npx', ['electron', '.'], {
      cwd: desktopRoot,
      stdio: 'inherit',
      shell: isWin,
      env: { ...process.env, JISR_VITE_URL: 'http://localhost:5174' },
    });
    elec.on('exit', () => {
      try { vite.kill(); } catch {}
      process.exit(0);
    });
  }, 1500);
});
