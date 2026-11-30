import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function runQgisExportProcess(executable, args, env, timeout = 300_000) {
  const windows = process.platform === 'win32';
  const child = spawn(executable, args, {
    env, windowsHide: true, detached: !windows, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192); });
  return new Promise((resolve, reject) => {
    let termination;
    const timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) {
        // A custom launcher can exit while a descendant keeps its stderr pipe open.
        termination = Promise.resolve();
        child.stderr.destroy();
        return;
      }
      termination = Promise.resolve().then(() => {
        if (windows) {
          return run('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 })
            .then(() => undefined);
        }
        process.kill(-child.pid, 'SIGKILL');
      }).catch((error) => {
        child.stderr.destroy();
        child.kill('SIGKILL');
        return error;
      });
    }, timeout);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', async (code) => {
      clearTimeout(timer);
      if (termination) {
        const cause = await termination;
        reject(new Error(`QGIS export timed out after ${timeout} ms`, { cause }));
      } else if (code !== 0) {
        reject(new Error(`QGIS export exited with code ${code}\n${stderr}`));
      } else {
        resolve();
      }
    });
  });
}
