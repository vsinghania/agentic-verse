import { spawn } from 'node:child_process';
import { devNull } from 'node:os';
import { createInterface } from 'node:readline';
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
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';

  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });

  context.after(async () => {
    child.kill('SIGKILL');
    await exited;
  });

  async function waitForListening(): Promise<number> {
    const lines = createInterface({ input: child.stdout });
    const started = new Promise<number>((resolve) => {
      lines.on('line', (line) => {
        const log: unknown = JSON.parse(line);
        if (
          typeof log === 'object' &&
          log !== null &&
          'msg' in log &&
          log.msg === 'HTTP server started' &&
          'port' in log &&
          typeof log.port === 'number'
        ) {
          resolve(log.port);
        }
      });
    });
    const signal = AbortSignal.timeout(5_000);
    const timed_out = new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error(`API startup timed out\n${output}`)), {
        once: true,
      });
    });
    const early_exit = exited.then(() => {
      throw new Error(`API exited before listening\n${output}`);
    });

    try {
      return await Promise.race([started, timed_out, early_exit]);
    } finally {
      lines.close();
    }
  }

  return { child, exited, waitForListening, output: () => output };
}
