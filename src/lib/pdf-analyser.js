import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

/**
 * pdf-crawler's scripts/analyse_files.py as a function: `analyse(files, site)`
 * takes [{ path, url, site }] and resolves to its results, in order. It runs
 * as a child process without blocking the event loop, so the job server's
 * other slots keep working while a PDF is analysed.
 */
export function pythonAnalyser(checkerDir, python) {
  return async (files, site) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-audit-io-'));
    try {
      const input = path.join(dir, 'files.json');
      const output = path.join(dir, 'results.json');
      fs.writeFileSync(input, JSON.stringify(files));
      const code = await new Promise((resolve, reject) => {
        const child = spawn(python, [
          path.join(checkerDir, 'scripts', 'analyse_files.py'),
          '--input', input,
          '--output', output,
          '--per-file-timeout', String(site.perFileTimeout),
          '--max-file-size', String(site.maxFileMb),
        ], { stdio: ['ignore', 'inherit', 'inherit'] });
        const timer = setTimeout(() => child.kill('SIGKILL'), (site.perFileTimeout + 30) * 1000 * files.length);
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (c, signal) => { clearTimeout(timer); resolve(c ?? signal); });
      });
      if (code !== 0) throw new Error(`analyse_files.py exited with ${code}`);
      return JSON.parse(fs.readFileSync(output, 'utf8')).results;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}
