import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCodexPromptInput } from '../src/auditor/codex-context.js';
import { configuredMarkdown } from '../src/auditor/compact.js';
import { componentCosts, macroRows } from '../src/auditor/estimate.js';
import { decodeAntigravityContextBreakdown } from '../src/providers/antigravity/proto.js';
import type { ProviderAuditSection } from '../src/auditor/types.js';

const section = { inventory: [] } as unknown as ProviderAuditSection;

test('Codex prompt input keeps every block, including unknown ones', () => {
  const text = (role: string, value: string) => ({ type: 'message', role, content: [{ type: 'input_text', text: value }] });
  const result = parseCodexPromptInput(JSON.stringify([
    { type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions' }, { type: 'namespace', name: 'mcp__x' }] },
    text('developer', 'You are Codex'),
    text('developer', '<skills_instructions>\n- demo: (file: r0/demo/SKILL.md)\n</skills_instructions>'),
    text('user', '# AGENTS.md instructions\nPRIVATE'),
    { type: 'future_block', body: 'PRIVATE' },
  ]), section)!;
  assert.deepEqual(macroRows(result.rows).map(row => row.tokens !== null), [true, true, true, false, true, true, true]);
  assert.equal(result.subtotalTokens, result.rows.reduce((sum, row) => sum + row.tokens!, 0));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  assert.equal(parseCodexPromptInput('[]', section), undefined);
});

test('Antigravity breakdown is decoded only when categories add up', () => {
  const num = (field: number, value: number) => Buffer.from([field << 3, value]);
  const msg = (field: number, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts);
    return Buffer.concat([Buffer.from([(field << 3) | 2, body.length]), body]);
  };
  const blob = (total: number) => msg(1, msg(9, msg(10, num(1, total),
    msg(3, msg(1, msg(1, Buffer.from('Tools')), num(4, 7), msg(5, msg(1, Buffer.from('read_file')), num(3, 7)))))));
  assert.deepEqual(decodeAntigravityContextBreakdown(blob(7)),
    { total: 7, categories: [{ label: 'Tools', tokens: 7, entries: [{ name: 'read_file', tokens: 7 }] }] });
  assert.equal(decodeAntigravityContextBreakdown(blob(8)), undefined);
});

test('Current configuration costs win over the inventory heuristic', () => {
  const costs = componentCosts([['a', 169], ['b', 5]], {
    rows: [{ components: [{ componentId: 'a', estimatedTokens: 230 }] }],
  } as never);
  assert.deepEqual([costs.get('a'), costs.get('b')], [230, 5]);
});

test('A native catalog leaves unlisted skills without a cost and lists each entry once', () => {
  const current = {
    provider: 'codex', source: 'native_prompt', method: 'unicode_codepoints_div_4', coverage: 'partial',
    scope: 'global_configuration', subtotalTokens: 3, limitations: [],
    rows: [{ category: 'skills', label: 'Skills', tokens: 3, unquantifiedComponentIds: [],
      components: [{ componentId: 'x:skill:a', estimatedTokens: 2 }],
      nativeEntries: [
        { name: 'listed-once', source: 'user', estimatedTokens: 2, componentIds: ['x:skill:a'] },
        { name: 'orphan', source: 'unknown', estimatedTokens: 1, componentIds: [], path: '~/s/SKILL.md' },
      ] }],
  } as const;
  const costs = componentCosts([['x:skill:a', 9], ['x:skill:gone', 42]], current as never);
  assert.deepEqual([costs.get('x:skill:a'), costs.get('x:skill:gone')], [2, undefined]);
  const md = configuredMarkdown(current as never).join('\n');
  assert.equal(md.match(/listed-once/g)?.length, 1);
  assert.match(md, /`orphan` \|.*N\/A.*`~\/s\/SKILL\.md`/);
  const used = configuredMarkdown(current as never, { inventory: [], recent: { items: [
    { kind: 'skill', basis: 'explicit_invocation', name: 'orphan', calls: 2, lastObservedAt: '2026-12-01T00:00:00Z', componentCandidates: [] },
  ] } } as never).join('\n');
  assert.match(used, /`orphan` \|.*explicit 2 \(2026-12-01\)/);
  assert.match(used, /`listed-once` \|.*none observed/);
  const hostile = configuredMarkdown({ ...current, rows: [{ ...current.rows[0], components: [],
    nativeEntries: [{ name: 'x` |\n# FAKE', source: 'user', estimatedTokens: 1, componentIds: [] }] }] } as never).join('\n');
  assert.doesNotMatch(hostile, /\n# FAKE/);
});
