import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

interface ExtensionManifest {
  name: string;
  displayName: string;
  version: string;
  publisher: string;
  engines: { vscode: string };
  categories: string[];
  activationEvents: string[];
  main: string;
  contributes?: {
    viewsContainers?: {
      activitybar?: Array<{ id: string; title: string; icon: string }>;
    };
    views?: Record<string, Array<{ type: string; id: string; name: string }>>;
    commands?: Array<{ command: string; title: string }>;
    configuration?: {
      properties?: Record<string, { type?: string | string[]; default?: unknown; minimum?: number }>;
    };
  };
  dependencies?: Record<string, string>;
}

const rootDir = path.resolve(__dirname, '..', '..');
const manifestPath = path.join(rootDir, 'package.json');
const manifest = JSON.parse(
  fs.readFileSync(manifestPath, 'utf8')
) as ExtensionManifest;

test('manifest contains coherent bootstrap metadata and only approved runtime dependencies', () => {
  assert.equal(manifest.name, 'sentra');
  assert.equal(manifest.displayName, 'Sentra');
  assert.equal(manifest.version, '0.1.0');
  assert.equal(manifest.publisher, 'sentra-local');
  assert.equal(manifest.engines.vscode, '^1.101.0');
  assert.deepEqual(manifest.categories, ['Other']);
  assert.equal(manifest.main, './out/src/extension.js');
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}), ['smol-toml']);
});

test('compiled entry point declared in manifest exists', () => {
  const entryPoint = path.resolve(rootDir, manifest.main);
  assert.equal(fs.existsSync(entryPoint), true, `Missing entry point: ${entryPoint}`);
});

test('declared commands and sidebar view match ADR-001 through ADR-007', () => {
  assert.deepEqual(manifest.activationEvents, ['onStartupFinished']);
  const commands = manifest.contributes?.commands ?? [];
  assert.deepEqual(commands, [
    {
      command: 'sentra.verifyInstallation',
      title: 'Sentra: Verify Installation',
    },
    {
      command: 'sentra.runHarnessAudit',
      title: 'Sentra: Run Harness Audit',
    },
    {
      command: 'sentra.openDashboard',
      title: 'Sentra: Open Dashboard',
    },
    {
      command: 'sentra.openAuditor',
      title: 'Sentra: Open Harness Auditor',
    },
  ]);
  const containers = manifest.contributes?.viewsContainers?.activitybar ?? [];
  assert.equal(containers.some((c) => c.id === 'sentra'), true);
  const views = manifest.contributes?.views?.sentra ?? [];
  assert.equal(views.some((v) => v.id === 'sentra.sidebarView' && v.type === 'webview'), true);
  const configProps = manifest.contributes?.configuration?.properties ?? {};
  for (const p of ['codex', 'claude', 'antigravity'] as const) {
    const cap = configProps[`sentra.contextCapacity.${p}`] as Record<string, unknown> | undefined;
    assert.ok(cap, `sentra.contextCapacity.${p} must be registered in package.json`);
    assert.deepEqual(cap.type, ['integer', 'null']);
    assert.equal(cap.default, null);
    assert.equal(cap.minimum, 1000);
    assert.equal(cap.maximum, 10_000_000);
  }
  assert.ok(configProps['sentra.contextBudget.codex'], 'sentra.contextBudget.codex must be registered in package.json');
  assert.ok(configProps['sentra.contextBudget.claude'], 'sentra.contextBudget.claude must be registered in package.json');
  assert.equal(
    fs.existsSync(path.join(rootDir, 'out', 'webview', 'webview', 'main.js')),
    true,
    'Compiled webview ES module entry point must exist'
  );
});
