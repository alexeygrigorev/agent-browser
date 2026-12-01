import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

async function collectFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFiles(full));
    } else if (!entry.name.endsWith('.test.js')) {
      files.push(full);
    }
  }
  return files;
}

test('static scan: no foregrounding APIs or foreground Start-Process outside explicit allowlist', async () => {
  const dirs = ['src', 'extension', 'windows'];
  const files = (await Promise.all(dirs.map(d => collectFiles(join(ROOT, d))))).flat();
  const violations = [];

  const allowlist = {
    'extension/background.js': [
      /const FORBIDDEN_CDP_METHODS = new Set\(\['Page\.bringToFront', 'Target\.activateTarget'\]\);/
    ]
  };

  const checks = [
    { name: 'Page.bringToFront', pattern: /Page\.bringToFront/ },
    { name: 'Target.activateTarget', pattern: /Target\.activateTarget/ },
    { name: 'ensureForeground', pattern: /\bensureForeground\b/ },
    { name: 'tabs.update(active:true)', pattern: /tabs\.update\([^)]*active\s*:\s*true/ },
    { name: 'windows.update(focused:true)', pattern: /windows\.update\([^)]*focused\s*:\s*true/ },
    { name: 'windows.create(focused:true)', pattern: /windows\.create\([^)]*focused\s*:\s*true/ },
    { name: 'Start-Process', pattern: /\bStart-Process\b/ }
  ];

  for (const file of files) {
    const rel = relative(ROOT, file).replace(/\\/g, '/');
    const content = await readFile(file, 'utf8');
    const lines = content.split(/\r?\n/);
    const allowed = allowlist[rel] || [];
    lines.forEach((line, idx) => {
      for (const check of checks) {
        if (check.pattern.test(line) && !allowed.some(re => re.test(line))) {
          violations.push(`${rel}:${idx + 1} matched ${check.name}: ${line.trim()}`);
        }
      }
    });
  }

  assert.deepEqual(violations, [], `Foregrounding patterns found:\n${violations.join('\n')}`);
});

test('windows/managed-chrome.ps1 uses SW_SHOWNOACTIVATE and skips -Ensure while user is active', async () => {
  const ps1 = await readFile(join(ROOT, 'windows/managed-chrome.ps1'), 'utf8');
  assert.match(ps1, /SW_SHOWNOACTIVATE\s*=\s*4/);
  assert.match(ps1, /StartNoActivate/);
  assert.match(ps1, /GetUserIdleSeconds/);
  assert.match(ps1, /ActiveIdleSeconds/);
});
