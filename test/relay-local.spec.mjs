import { test } from '@playwright/test';
import { execFileSync } from 'node:child_process';

if (process.env.OCP_LOCAL === '1') {
  test('relay uses the disposable local Worker', () => {
    execFileSync(process.env.OCP_PYTHON || 'python', ['-m', 'pytest', '-q'], {
      cwd: 'relay', stdio: 'inherit', timeout: 60000,
    });
  });
}
