import { spawn } from 'node:child_process';
import { devNull } from 'node:os';
import type { TestContext } from 'node:test';

export function launchApi(context: TestContext, env: NodeJS.ProcessEnv = {}) {
  const args = env.TEST_BUILT_API === 'true'
    ? ['dist/web-server/server.js']
    : ['--import', 'tsx', 'src/web-server/server.ts'];
  const child = spawn(process.execPath, args, {
    env: {
      PATH: process.env.PATH,
      DOTENV_PATH: devNull,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'info',
      DATABASE_URL: 'postgresql://agenticverse@127.0.0.1:1/agenticverse',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';

  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const listening = new Promise<number>((resolve) => {
    child.once('message', (message: unknown) => {
      if (message && typeof message === 'object' && 'port' in message && typeof message.port === 'number') {
        resolve(message.port);
      }
    });
  });

  context.after(async () => {
    child.kill('SIGKILL');
    await exited;
  });

  async function waitForListening(): Promise<number> {
    let timer: NodeJS.Timeout | undefined;
    const timed_out = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`API startup timed out\n${output}`)), 5000);
    });
    const early_exit = exited.then(() => {
      throw new Error(`API exited before listening\n${output}`);
    });

    try {
      return await Promise.race([listening, timed_out, early_exit]);
    } finally {
      clearTimeout(timer);
    }
  }

  return { child, exited, waitForListening, output: () => output };
}
