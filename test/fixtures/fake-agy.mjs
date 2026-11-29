// Fake Antigravity CLI fixture for deterministic quota tests (zero network, zero real quota).
const arg = process.argv[2];
const mode = process.env.FAKE_AGY_MODE ?? 'ok';

if (arg === '--version') {
  process.stdout.write(`${process.env.FAKE_AGY_VERSION ?? '1.5.16'}\n`);
  process.exit(0);
}

if (arg === '-p' && process.argv[3] === '/quota') {
  if (mode === 'check_env') {
    const leaked = ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY']
      .filter((k) => Boolean(process.env[k]));
    if (leaked.length > 0) {
      process.stderr.write(`LEAKED:${leaked.join(',')}\n`);
      process.exit(3);
    }
  }
  if (mode === 'slow') {
    setTimeout(() => {
      process.stdout.write('{"status":"SUCCESS","num_turns":0,"command":{"name":"usage","data":{"groups":[]}}}\n');
      process.exit(0);
    }, 5000);
  } else if (mode === 'exit_err') {
    process.stderr.write('simulated error\n');
    process.exit(1);
  } else if (mode === 'bad_json') {
    process.stdout.write('not-json\n');
    process.exit(0);
  } else if (mode === 'nonzero_turns') {
    process.stdout.write(JSON.stringify({
      status: 'SUCCESS',
      num_turns: 1,
      command: { name: 'usage', data: { groups: [] } },
    }));
    process.exit(0);
  } else if (mode === 'wrong_command') {
    process.stdout.write(JSON.stringify({
      status: 'SUCCESS',
      num_turns: 0,
      command: { name: 'other', data: { groups: [] } },
    }));
    process.exit(0);
  } else {
    const resetFuture = process.env.FAKE_AGY_RESET ?? '2026-12-03T18:00:00Z';
    const rem5h = Number(process.env.FAKE_AGY_REM_5H ?? '0.15');
    process.stdout.write(
      JSON.stringify({
        conversation_id: '',
        status: 'SUCCESS',
        num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: resetFuture },
                  { id: 'gemini-5h', window: '5h', remaining_fraction: rem5h, reset_time: resetFuture },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
                  { id: '3p-5h', window: '5h', remaining_fraction: 0.9, reset_time: 'invalid-date' },
                ],
              },
            ],
          },
        },
      }) + '\n'
    );
    process.exit(0);
  }
} else {
  process.stderr.write(`unexpected args: ${process.argv.slice(2).join(' ')}\n`);
  process.exit(2);
}
