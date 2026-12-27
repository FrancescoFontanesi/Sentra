import assert from 'node:assert/strict';

if (process.argv[2] === 'hang') {
  setInterval(() => {}, 1000);
} else {
  const args = process.argv.slice(3);
  assert.ok(args.includes('/context'));
  assert.ok(args.includes('--no-session-persistence'));
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.disableAllHooks, true);
  assert.equal(process.env.ANTHROPIC_BASE_URL, settings.env.ANTHROPIC_BASE_URL);
  const local = process.env.ANTHROPIC_BASE_URL;
  const count = await fetch(local + '/v1/messages/count_tokens?beta=true', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({messages: []}),
  });
  assert.equal(count.status, process.argv[2] === 'redirect' ? 400 : 200);
  const blocked = await fetch(local + '/v1/messages', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}',
  });
  assert.equal(blocked.status, 400);
  const result = '## Context Usage\n\n**Model:** claude-opus-5-5\n**Tokens:** 26.3k / 600k (4%)\n\n' +
    '### Estimated usage by category\n\n| Category | Tokens | Percentage |\n|---|---|---|\n' +
    '| System prompt | 3.4k | 0.6% |\n| System tools | 11.9k | 2% |\n| System tools (deferred) | 8.5k | 1% |\n' +
    '| MCP tools | 270 | 0.1% |\n| Custom agents | 338 | 0.1% |\n| Memory files | 1.8k | 0.3% |\n' +
    '| Skills | 6.6k | 1.1% |\n| Messages | 1.9k | 0.3% |\n| Free space | 540.7k | 90% |\n| Autocompact buffer | 33k | 5.5% |\n' +
    '\n### Skills\n| Skill | Source | Tokens |\n|---|---|---|\n| demo | User | ~230 |\n| internal | Built-in | ~80 |\n' +
    '\n### Memory Files\n| Type | Path | Tokens |\n|---|---|---|\n| User | /PRIVATE_HOME/CLAUDE.md | 1.8k |\n';
  process.stdout.write(JSON.stringify({
    is_error: false, num_turns: 0, total_cost_usd: 0, result,
    usage: {input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0},
  }));
}
