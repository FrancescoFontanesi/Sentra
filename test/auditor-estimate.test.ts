import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateInitialContext } from '../src/auditor/estimate.js';
import type { CollectedProviderData } from '../src/auditor/collect.js';

test('estimates catalog metadata separately from invocation text and excludes disabled skills', () => {
  const lifecycle = { discovered: true, installed: 'yes', declared: true, enabled: 'enabled', applicableToWorkspace: 'yes', exposedToModel: 'unknown', invokedInRuntime: 'unknown' };
  const skill = (id: string, disabled: boolean) => ({ id, provider: 'codex', category: 'skill', name: id, scope: 'user', sourcePath: id, lifecycle: { ...lifecycle, enabled: disabled ? 'disabled' : 'enabled' }, footprint: {}, provenance: 'observed', details: { disableModelInvocation: disabled, frontmatterSupported: true } });
  const data = { provider: 'codex', inventory: [skill('one', false), skill('two', true)], internalMeta: new Map([['one', { componentId: 'one', skillMetadataCodePoints: 5, textCodePoints: 41 }], ['two', { componentId: 'two', skillMetadataCodePoints: 100, textCodePoints: 80 }]]), runtime: {}, runtimeFootprint: {}, runtimeToolSchemas: [] } as unknown as CollectedProviderData;
  const result = estimateInitialContext(data);
  assert.equal(result.components[0]?.initialTokens, 2);
  assert.equal(result.components[0]?.onInvocationTokens, 11);
  assert.equal(result.components[1]?.initialTokens, 0);
  assert.equal(result.subtotalTokens, 2);
});
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectCodexAudit, collectClaudeAudit } from '../src/auditor/collect.js';
import { collectAntigravityAudit } from '../src/auditor/collect-antigravity.js';

test('all providers count Unicode skill text without companion assets', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-estimate-'));
  try {
    const home = path.join(root, 'home');
    const skill = path.join(home, '.agents', 'skills', 'sample');
    fs.mkdirSync(skill, { recursive: true });
    const text = '---\nname: sample\ndescription: \u{1F600}\u{1F600}\n---\nBody \u{1F600}\n';
    fs.writeFileSync(path.join(skill, 'SKILL.md'), text);
    fs.writeFileSync(path.join(skill, 'asset.bin'), Buffer.alloc(100000));
    const claudeSkill = path.join(home, '.claude', 'skills', 'sample');
    fs.mkdirSync(claudeSkill, { recursive: true });
    fs.writeFileSync(path.join(claudeSkill, 'SKILL.md'), text);
    const options = { homeDir: home, codexHome: path.join(home, '.codex'), claudeConfigDir: path.join(home, '.claude'), claudeJsonPath: path.join(home, '.claude.json'), antigravityDir: path.join(home, '.antigravity'), antigravityCliDir: path.join(home, '.antigravity-cli'), antigravityConfigDir: path.join(home, '.antigravity-config'), env: {} };
    for (const collect of [collectCodexAudit, collectClaudeAudit, collectAntigravityAudit]) {
      const data = await collect(options);
      const component = data.inventory.find(c => c.category === 'skill' && c.name === 'sample');
      assert.ok(component, data.provider);
      const estimated = estimateInitialContext(data).components.find(c => c.componentId === component.id)!;
      assert.equal(estimated.initialTokens, 2, data.provider);
      assert.equal(estimated.onInvocationTokens, Math.ceil([...text].length / 4), data.provider);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('unknown and conditional surfaces do not enter the subtotal', () => {
  const life = { discovered: true, installed: 'yes', declared: true, enabled: 'enabled', applicableToWorkspace: 'conditional', exposedToModel: 'unknown', invokedInRuntime: 'unknown' };
  const comp = { id: 'rule', provider: 'claude', category: 'instruction_file', name: 'rule', scope: 'workspace', sourcePath: 'rule', lifecycle: life, footprint: {}, provenance: 'observed', details: { applicability: 'conditional_paths' } };
  const data = { inventory: [comp], internalMeta: new Map([['rule', { componentId: 'rule', textCodePoints: 20 }], ['__runtime_estimate__', { componentId: '__runtime_estimate__', runtimeSystemCodePoints: 9 }]]) } as unknown as CollectedProviderData;
  const result = estimateInitialContext(data);
  assert.equal(result.components[0]?.initialTokens, 5);
  assert.equal(result.components[0]?.counted, false);
  assert.equal(result.subtotalTokens, null);
  assert.equal(result.categories.system_prompt.estimatedTokens, 3);
});

test('canonical aliases and plugin containers do not duplicate known costs', () => {
  const life = { discovered: true, installed: 'yes', declared: true, enabled: 'enabled', applicableToWorkspace: 'yes', exposedToModel: 'unknown', invokedInRuntime: 'unknown' };
  const skill = (id: string) => ({ id, provider: 'codex', category: 'skill', name: id, scope: 'user', sourcePath: id, canonicalPath: '/same/SKILL.md', lifecycle: life, footprint: {}, provenance: 'observed', details: {} });
  const plugin = { ...skill('plugin'), category: 'plugin', canonicalPath: '/plugin', details: {} };
  const mcp = { ...skill('mcp'), category: 'mcp_server', canonicalPath: '/mcp', details: {} };
  const data = { inventory: [skill('one'), skill('alias'), plugin, mcp], internalMeta: new Map([['one', { componentId: 'one', skillMetadataCodePoints: 8 }], ['alias', { componentId: 'alias', skillMetadataCodePoints: 8 }]]) } as unknown as CollectedProviderData;
  const result = estimateInitialContext(data);
  assert.equal(result.subtotalTokens, 2);
  assert.equal(result.components[1]?.counted, false);
  assert.equal(result.components[2]?.initialTokens, null);
  assert.equal(result.components[3]?.initialTokens, null);
  assert.equal(result.categories.mcp_tools.estimatedTokens, null);
});

test('session tool definitions distinguish MCP from system tools and remain outside subtotal', () => {
  const life = { discovered: true, installed: 'yes', declared: true, enabled: 'enabled', applicableToWorkspace: 'yes', exposedToModel: 'unknown', invokedInRuntime: 'unknown' };
  const server = { id: 'mcp', provider: 'claude', category: 'mcp_server', name: 'files', scope: 'user', sourcePath: 'config', lifecycle: life, footprint: {}, provenance: 'observed', details: { serverName: 'files' } };
  const data = { inventory: [server], internalMeta: new Map([['mcp', { componentId: 'mcp', runtimeMcpCodePoints: 12 }], ['__runtime_estimate__', { componentId: '__runtime_estimate__', runtimeSystemToolsCodePoints: 20, runtimeMcpCodePoints: 12 }]]) } as unknown as CollectedProviderData;
  const result = estimateInitialContext(data);
  assert.equal(result.categories.system_tools.estimatedTokens, 5);
  assert.equal(result.categories.mcp_tools.estimatedTokens, 3);
  assert.equal(result.components[0]?.initialTokens, 3);
  assert.equal(result.components[0]?.counted, false);
  assert.equal(result.subtotalTokens, null);
});

test('conditional instructions remain visible in their potential category', () => {
  const lifecycle = { discovered: true, installed: 'yes', declared: true, enabled: 'enabled', applicableToWorkspace: 'conditional', exposedToModel: 'unknown', invokedInRuntime: 'unknown' };
  const data = { inventory: [{ id: 'rule', provider: 'claude', category: 'instruction_file', name: 'rule', scope: 'workspace', sourcePath: 'rule', lifecycle, footprint: {}, provenance: 'observed', details: { applicability: 'conditional_paths' } }], internalMeta: new Map([['rule', { componentId: 'rule', textCodePoints: 20 }]]) } as unknown as CollectedProviderData;
  const result = estimateInitialContext(data);
  assert.equal(result.categories.instructions_rules_memory.estimatedTokens, 5);
  assert.equal(result.subtotalTokens, null);
});

test('Claude recorded tool definitions flow into separate partial estimates without exporting descriptions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-mcp-estimate-'));
  try {
    const home = path.join(root, 'home'), config = path.join(home, '.claude'), workspace = path.join(root, 'workspace');
    const dir = path.join(config, 'projects', 'p');
    fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { files: { command: 'server' } } }));
    const mcp = { name: 'mcp__files__open', description: 'private description', input_schema: { type: 'object' } };
    const native = { name: 'Read', description: 'read text', input_schema: { type: 'object' } };
    fs.writeFileSync(path.join(dir, 'session.jsonl'), [JSON.stringify({ type: 'user', sessionId: 'session', cwd: workspace, timestamp: '2026-01-01T00:00:00Z', message: { content: 'hello' } }), JSON.stringify({ type: 'api-request-shape', sessionId: 'session', shapeHash: 'one', timestamp: '2026-01-01T00:00:01Z', shape: { tools: [mcp, native] } })].join('\n') + '\n');
    const data = await collectClaudeAudit({ homeDir: home, claudeConfigDir: config, claudeJsonPath: path.join(home, '.claude.json'), workspace, vscodeWorkspaceTrusted: true, managedClaudeDirs: [], env: {}, checkPidLiveness: false });
    const result = estimateInitialContext(data);
    assert.equal(result.categories.mcp_tools.estimatedTokens, Math.ceil([...JSON.stringify(mcp)].length / 4));
    assert.equal(result.categories.system_tools.estimatedTokens, Math.ceil([...JSON.stringify(native)].length / 4));
    assert.equal(result.components.find(c => c.category === 'mcp_tools')?.initialTokens, result.categories.mcp_tools.estimatedTokens);
    assert.doesNotMatch(JSON.stringify(result), /private description/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Antigravity local cache measures only tool fields and labels them as local potential', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-cache-estimate-'));
  try {
    const agy = path.join(root, 'agy'), config = path.join(root, 'config'), cache = path.join(agy, 'mcp', 'files');
    fs.mkdirSync(cache, { recursive: true }); fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'mcp_config.json'), JSON.stringify({ mcpServers: { files: { command: 'server' } } }));
    const definition = { name: 'open', description: 'open file', parameters: { type: 'object' } };
    fs.writeFileSync(path.join(cache, 'open.json'), JSON.stringify({ ...definition, unrelated: 'x'.repeat(10000) }));
    const data = await collectAntigravityAudit({ homeDir: root, antigravityDir: agy, antigravityCliDir: path.join(root, 'cli'), antigravityConfigDir: config, env: {} });
    const result = estimateInitialContext(data);
    assert.equal(result.categories.mcp_tools.estimatedTokens, Math.ceil([...JSON.stringify(definition)].length / 4));
    assert.match(result.components.find(c => c.category === 'mcp_tools')!.basis, /local/);
    assert.equal(result.subtotalTokens, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('disabled or conditional alias cannot suppress a later active alias', () => {
  const life = { discovered: true, installed: 'yes', declared: true, enabled: 'enabled', applicableToWorkspace: 'yes', exposedToModel: 'unknown', invokedInRuntime: 'unknown' };
  const rule = (id: string, enabled: string, applicableToWorkspace: string) => ({ id, provider: 'claude', category: 'instruction_file', name: id, scope: 'workspace', sourcePath: id, canonicalPath: '/same/rule.md', lifecycle: { ...life, enabled, applicableToWorkspace }, footprint: {}, provenance: 'observed', details: {} });
  for (const first of [rule('first', 'disabled', 'yes'), rule('first', 'enabled', 'conditional')]) {
    const data = { inventory: [first, rule('active', 'enabled', 'yes')], internalMeta: new Map([['first', { componentId: 'first', textCodePoints: 40 }], ['active', { componentId: 'active', textCodePoints: 40 }]]) } as unknown as CollectedProviderData;
    const result = estimateInitialContext(data);
    assert.equal(result.subtotalTokens, 10);
    assert.equal(result.categories.instructions_rules_memory.estimatedTokens, 10);
    assert.equal(result.components[1]?.counted, true);
    assert.equal(result.categories.instructions_rules_memory.basis, 'potential_including_conditional');
  }
});

test('block skill descriptions contribute catalog metadata without treating the body as startup text', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-block-description-'));
  try {
    const dir = path.join(root, '.claude/skills/demo');
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: demo\ndescription: >-\n  first line\n  second line\ndisable-model-invocation: false\n---\nPRIVATE_BODY');
    const data = await collectClaudeAudit({homeDir: root, env: {}, managedClaudeDirs: [], checkPidLiveness: false});
    const skill = data.inventory.find(c => c.category === 'skill')!;
    assert.equal(data.internalMeta.get(skill.id)!.skillMetadataCodePoints, [...'demofirst line second line'].length);
    assert.ok(skill.uncertainties?.some(note => note.includes('yaml_frontmatter_unsupported')));
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
