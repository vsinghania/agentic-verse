import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { devNull } from 'node:os';

/** Runs the real operator command and checks that its output holds no credentials. */
export async function runMappingCli(env: NodeJS.ProcessEnv, args: string[], input = '') {
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/tenant_mapping.ts', ...args], {
    env: { PATH: process.env.PATH, DOTENV_PATH: devNull, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  // A command that rejects its arguments exits before it reads the input.
  child.stdin.on('error', () => undefined).end(input);
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
  assert.doesNotMatch(stdout + stderr, /private-|amqp|encrypted_credentials|    at /);
  return { code, stdout, stderr };
}
