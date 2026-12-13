import { expect, it, vi } from 'vitest';
import { restartDesktop } from '../src/config/restart.js';
function fixture(sequence: boolean[]) {
  return {
    running: async () => (sequence.length > 1 ? sequence.shift()! : sequence[0]!),
    quit: vi.fn(async () => {}),
    launch: vi.fn(async () => {}),
    wait: async () => {},
  };
}
it('does not reopen an app that declined to exit', async () => {
  const app = fixture([true]);
  await expect(restartDesktop(app)).rejects.toThrow('Quit not confirmed');
  expect(app.launch).not.toHaveBeenCalled();
});
it('checks that the process actually started', async () => {
  const app = fixture([false]);
  await expect(restartDesktop(app)).rejects.toThrow('Launch not confirmed');
  expect(app.quit).not.toHaveBeenCalled();
});
it('waits for both transitions before returning success', async () => {
  const app = fixture([true, true, false, false, true]);
  await restartDesktop(app);
  expect(app.launch).toHaveBeenCalledOnce();
  expect(app.quit).toHaveBeenCalledOnce();
});
it('continues after a lost quit reply only when the process actually exits', async () => {
  const app = fixture([true, false, true]);
  app.quit.mockRejectedValueOnce(new Error('lost reply'));
  await restartDesktop(app);
  expect(app.launch).toHaveBeenCalledOnce();
  const blocked = fixture([true]);
  blocked.quit.mockRejectedValueOnce(new Error('cancelled'));
  await expect(restartDesktop(blocked)).rejects.toThrow('Quit not confirmed');
  expect(blocked.launch).not.toHaveBeenCalled();
});
it('retries a missing launch once, including an early process exit', async () => {
  const app = fixture([false, true, ...Array(24).fill(false), true]);
  await restartDesktop(app);
  expect(app.launch).toHaveBeenCalledTimes(2);
  const absent = fixture([false]);
  absent.launch.mockRejectedValue(new Error('failed'));
  await expect(restartDesktop(absent)).rejects.toThrow('Launch not confirmed');
  expect(absent.launch).toHaveBeenCalledTimes(2);
});
it('does not launch twice if the first open timed out but the process appeared late', async () => {
  const app = fixture([...Array(25).fill(false), true]);
  app.launch.mockRejectedValueOnce(new Error('timeout'));
  await restartDesktop(app);
  expect(app.launch).toHaveBeenCalledOnce();
});

it('never quits a newly running app after the user chose Open', async () => {
  const app = fixture([true]);
  await restartDesktop(app, true);
  expect(app.quit).not.toHaveBeenCalled();
  expect(app.launch).not.toHaveBeenCalled();
  const stopped = fixture([false, true]);
  await restartDesktop(stopped, true);
  expect(stopped.launch).toHaveBeenCalledOnce();
  expect(stopped.quit).not.toHaveBeenCalled();
});
