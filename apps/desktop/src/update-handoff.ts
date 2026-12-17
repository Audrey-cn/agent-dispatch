import type { ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';

// A successful spawn only proves that the shell started. Keep the gateway
// running unless the helper has checked its inputs and can wait for our exit.
export async function waitForInstaller(
  child: ChildProcess & { stdout: Readable },
  timeoutMs = 15_000,
) {
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(Error('Installer startup timed out')), timeoutMs);
      function finish(error?: Error) {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      }
      child.once('error', finish);
      child.once('exit', () => finish(Error('Installer stopped')));
      child.stdout.once('error', finish);
      child.stdout.once('end', () => finish(Error('Installer did not acknowledge startup')));
      let response = '';
      child.stdout.on('data', chunk => {
        response += String(chunk);
        const lines = ['READY\n', 'READY\r\n'];
        if (lines.includes(response)) finish();
        else if (!lines.some(line => line.startsWith(response))) finish(Error('Unexpected installer response'));
      });
    });
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    child.stdout.destroy();
    child.unref();
  }
}
