import assert from 'node:assert/strict';

const mode = process.argv[2];
const args = process.argv.slice(3);
if (args[0] === '--version') {
  process.stdout.write(mode === 'old' ? '1.0.0' : '1.5.30');
} else {
  assert.equal(mode === 'old', false, 'An incompatible CLI must not receive slash commands');
  assert.equal(args[0], '-p');
  assert.equal(args[2], '--output-format');
  assert.equal(args[3], 'json');
  assert.ok(['/help', '/model', '/skills', '/agents'].includes(args[1]), 'Never send an unsupported /context');
  if (mode === 'hang') {
    setInterval(() => {}, 1000);
  } else {
    const name = args[1].slice(1);
    const data = name === 'help' ? {commands: ['model', 'skills', 'agents'].map(name => ({name}))} :
      name === 'model' ? {id: 'gemini-current', label: 'Gemini Current'} :
      name === 'agents' ? {agents: []} : {skills: [
        {name: 'demo', description: 'description', path: '/PRIVATE_HOME/demo/SKILL.md', builtin: false, model_invocable: true},
        {name: 'internal', description: 'builtin', path: '', builtin: true, model_invocable: true},
        {name: 'manual', description: 'skip', path: '', builtin: false, model_invocable: false},
      ]};
    if (mode === 'ambiguous' && name === 'skills') data.skills.push({...data.skills[0]});
    process.stdout.write(JSON.stringify({
      status: 'SUCCESS', conversation_id: mode === 'persisted' ? 'unexpected' : '',
      num_turns: mode === 'used' ? 1 : 0,
      usage: {input_tokens: 0, output_tokens: 0, total_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0},
      command: {name, data},
    }));
  }
}
