import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isCredentialOrSecretPath, isPathWithinRoot, isSensitivePath } from '../src/acquisition/paths.js';
import { parseTomlSafe, parseYamlFrontmatter, resolveAuthorizedRoots, sanitizeEndpoint } from '../src/auditor/readers.js';
import {
  formatAuditReportJson,
  formatAuditReportMarkdown,
  runHarnessAudit,
} from '../src/auditor/report.js';
import { parseClaudeTranscriptRecord } from '../src/providers/claude/parser.js';
import { parseCodexRolloutRecord } from '../src/providers/codex/parser.js';
import type {
  AgentDetails,
  HookDetails,
  McpServerDetails,
  PluginDetails,
  ProviderRoutingDetails,
  SkillDetails,
} from '../src/auditor/types.js';

const mkTmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function hashDirState(root: string): Record<string, { mtimeMs: number; sha256: string }> {
  const out: Record<string, { mtimeMs: number; sha256: string }> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        const st = fs.statSync(full);
        const h = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        out[path.relative(root, full)] = { mtimeMs: st.mtimeMs, sha256: h };
      }
    }
  };
  walk(root);
  return out;
}

test('path guards separate absolute credential denylist from usage-only config blocks', () => {
  assert.equal(isCredentialOrSecretPath('C:\\u\\.codex\\auth.json'), true);
  assert.equal(isCredentialOrSecretPath('C:\\u\\.claude\\.credentials.json'), true);
  assert.equal(isCredentialOrSecretPath('C:\\u\\proj\\.env.production'), true);
  assert.equal(isCredentialOrSecretPath('C:\\u\\.codex\\config.toml'), false);
  assert.equal(isCredentialOrSecretPath('C:\\u\\.claude\\settings.json'), false);
  // ADR-002 usage acquisition guard remains unchanged:
  assert.equal(isSensitivePath('C:\\u\\.codex\\config.toml'), true);
  assert.equal(isSensitivePath('C:\\u\\.claude\\settings.json'), true);
  assert.equal(isSensitivePath('C:\\u\\.codex\\auth.json'), true);
});

test('TOML parsing via smol-toml handles Windows quoted keys, multiline strings, arrays, nested tables, and malformed TOML', () => {
  const toml = [
    'model = "gpt-5.4"',
    'notify = ["powershell", "-Command", "echo secret-arg"]',
    '[model_providers.custom]',
    'base_url = "https://user:pass@proxy.example.com:8443/v1/secret?token=abc"',
    '[plugins."ponytail@ponytail"]',
    'enabled = true',
    "[hooks.state.'C:\\Users\\Demo\\.codex\\hooks.json:stop:0:0']",
    'trusted_hash = "deadbeef"',
    '[agents]',
    'developer_instructions = """',
    'Line 1',
    'Line 2',
    '"""',
    '[__proto__]',
    'polluted = true',
  ].join('\n');

  const ok = parseTomlSafe(toml);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.data.model, 'gpt-5.4');
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(ok.data, '__proto__'), false);
    const plugins = ok.data.plugins as Record<string, { enabled: boolean }>;
    assert.equal(plugins['ponytail@ponytail']?.enabled, true);
  }

  const ep = sanitizeEndpoint('https://user:pass@proxy.example.com:8443/v1/secret?token=abc');
  assert.equal(ep.origin, 'https://proxy.example.com:8443');
  assert.equal(ep.hasStrippedParts, true);

  const bad = parseTomlSafe('[broken\nkey = ');
  assert.equal(bad.ok, false);
});

test('YAML frontmatter parser supports bounded fields and explicitly flags unsupported constructs', () => {
  const supported = parseYamlFrontmatter([
    '---',
    'name: demo-skill',
    'description: A short description',
    'disable-model-invocation: true',
    'allowed-tools:',
    '  - Read',
    '  - Grep',
    'metadata:',
    '  author: team',
    '---',
    '# Body',
  ].join('\n'));
  assert.equal(supported.present, true);
  assert.equal(supported.supported, true);
  assert.equal(supported.fields.name, 'demo-skill');
  assert.equal(supported.fields['disable-model-invocation'], true);
  assert.deepEqual(supported.fields['allowed-tools'], ['Read', 'Grep']);

  const unsupported = parseYamlFrontmatter([
    '---',
    'name: complex-skill',
    'description: |',
    '  multiline block scalar',
    'ref: *alias_val',
    'custom: !!python/object:bad',
    '---',
    '# Body',
  ].join('\n'));
  assert.equal(unsupported.present, true);
  assert.equal(unsupported.supported, false);
  assert.ok(unsupported.unsupportedReasons.includes('yaml_block_scalar'));
  assert.ok(unsupported.unsupportedReasons.includes('yaml_anchors_or_aliases'));
  assert.ok(unsupported.unsupportedReasons.includes('yaml_explicit_tags'));
});

test('Codex static + runtime audit: discovery, trust separation, symlink dedup, external boundary, overlaps, and deduped runtime', async () => {
  const tmp = mkTmp('sentra-audit-codex-');
  const home = path.join(tmp, 'home');
  const codexHome = path.join(home, '.codex');
  const agentsSkills = path.join(home, '.agents', 'skills');
  const externalDir = path.join(tmp, 'outside-secret-dir');
  const workspace = path.join(tmp, 'repo');
  const managed = path.join(tmp, 'managed-codex');

  try {
    // Secrets that MUST never appear in report
    writeFile(path.join(codexHome, 'auth.json'), '{"access_token":"SUPER_SECRET_CODEX_TOKEN"}');
    writeFile(path.join(workspace, '.env'), 'OPENAI_API_KEY=SUPER_SECRET_ENV_VAL\n');
    writeFile(path.join(externalDir, 'ext-skill', 'SKILL.md'), '---\nname: ext\n---\nEXTERNAL_SECRET_PROSE\n');

    const escapedWs = workspace.replace(/\\/g, '\\\\');
    const hookFile = path.join(codexHome, 'hooks.json');
    writeFile(
      path.join(codexHome, 'config.toml'),
      [
        'model = "gpt-5.4"',
        'model_reasoning_effort = "high"',
        'openai_base_url = "https://tok:pw@api.proxy.local:9000/v1/chat?key=SECRET_QUERY"',
        'sandbox_mode = "workspace-write"',
        'approval_policy = "on-request"',
        'notify = ["C:\\\\tools\\\\notifier.exe", "--secret-token=ARG_SECRET_123"]',
        '[mcp_servers.alpha]',
        'command = "C:\\\\bin\\\\mcp-alpha.exe"',
        'args = ["--token", "SECRET_MCP_ARG"]',
        'enabled = true',
        '[mcp_servers.alpha.env]',
        'API_SECRET = "SECRET_ENV_VALUE_999"',
        '[mcp_servers.plain_a]',
        'url = "https://mcp.example.org"',
        '[mcp_servers.plain_b]',
        'url = "https://mcp.example.org"',
        '[plugins."demo@market"]',
        'enabled = true',
        `[hooks.state.'${hookFile}:stop:0:0']`,
        'trusted_hash = "NEVER_EXPORT_THIS_HASH"',
        `[projects."${escapedWs}"]`,
        'trust_level = "trusted"',
      ].join('\n')
    );

    // Workspace config overriding model + duplicating alpha projection (with omitted args) + untrusted-style check
    writeFile(
      path.join(workspace, '.codex', 'config.toml'),
      [
        'model = "gpt-5.4-mini"',
        '[mcp_servers.alpha]',
        'command = "C:\\\\other\\\\mcp-alpha.exe"',
        'args = ["--token", "DIFFERENT_SECRET_ARG"]',
        '[mcp_servers.alpha.env]',
        'API_SECRET = "OTHER_SECRET_VALUE"',
      ].join('\n')
    );
    writeFile(path.join(managed, 'config.toml'), 'approval_policy = "never"\n');

    writeFile(
      hookFile,
      JSON.stringify({
        hooks: {
          Stop: [{ matcher: 'always', hooks: [{ type: 'command', command: 'node C:\\scripts\\stop.js --key=SECRET_HOOK_ARG' }] }],
        },
      })
    );

    // Instruction files: exact duplicate content across distinct canonical files + AGENTS.override.md
    const sharedInstr = '# Shared Instructions\nPRIVATE_INSTRUCTION_BODY_NEVER_EXPORT\nSee @docs/guide.md and [ext](../outside-secret-dir/ext-skill/SKILL.md)\n';
    writeFile(path.join(codexHome, 'AGENTS.md'), sharedInstr);
    writeFile(path.join(workspace, 'AGENTS.md'), sharedInstr);
    writeFile(path.join(workspace, 'AGENTS.override.md'), '# Override\nOverride prose\n');
    writeFile(path.join(workspace, 'docs', 'guide.md'), '# Guide\n');

    // Skill in ~/.agents/skills + symlink from ~/.codex/skills pointing to the SAME canonical file
    const canonicalSkillDir = path.join(agentsSkills, 'shared-skill');
    writeFile(path.join(canonicalSkillDir, 'SKILL.md'), '---\nname: shared-skill\ndescription: Shared\n---\nSKILL_PROSE_NEVER_EXPORT\n');
    writeFile(path.join(canonicalSkillDir, 'helper.txt'), 'companion data 12345');
    fs.mkdirSync(path.join(codexHome, 'skills'), { recursive: true });
    let createdSymlink = false;
    try {
      fs.symlinkSync(canonicalSkillDir, path.join(codexHome, 'skills', 'shared-skill'), 'junction');
      fs.symlinkSync(path.join(externalDir, 'ext-skill'), path.join(codexHome, 'skills', 'external-skill'), 'junction');
      createdSymlink = true;
    } catch {
      // Fallback if environment disallows symlink/junction creation.
    }

    // Skill with unsupported YAML frontmatter + name collision across scopes (possible_override)
    writeFile(path.join(codexHome, 'skills', 'collide-skill', 'SKILL.md'), '---\nname: collide-skill\ndescription: |\n  block\n---\nBody A\n');
    writeFile(path.join(workspace, '.codex', 'skills', 'collide-skill', 'SKILL.md'), '---\nname: collide-skill\ndescription: Workspace version\n---\nBody B different\n');

    // Same-scope identifier collision (distinct files & distinct content across ~/.codex/skills and ~/.agents/skills)
    writeFile(path.join(codexHome, 'skills', 'same-name', 'SKILL.md'), '---\nname: same-name\n---\nVersion from codex skills\n');
    writeFile(path.join(agentsSkills, 'same-name', 'SKILL.md'), '---\nname: same-name\n---\nDifferent version from agents skills\n');

    // Agent TOML definition
    writeFile(
      path.join(codexHome, 'agents', 'reviewer.toml'),
      'name = "reviewer"\nmodel = "gpt-5.4"\nmodel_reasoning_effort = "medium"\ndeveloper_instructions = """\nAGENT_PROMPT_NEVER_EXPORT\n"""\n'
    );

    // Plugin in cache with skill + MCP
    const plugDir = path.join(codexHome, 'plugins', 'cache', 'market', 'demo', '1.0.0');
    writeFile(path.join(plugDir, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));
    writeFile(path.join(plugDir, 'skills', 'plug-skill', 'SKILL.md'), '---\nname: plug-skill\n---\nPlugin skill\n');
    writeFile(
      path.join(plugDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { plug_srv: { command: 'node', args: ['srv.js'] } } })
    );

    // Codex rollout with additional_tools (nested namespace + duplicate schema), duplicate call_id, disabled_plugin_ids, and subagent
    const rolloutPath = path.join(codexHome, 'sessions', '2026', '11', '25', 'rollout-sess-1.jsonl');
    const dupSchema = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] };
    writeFile(
      rolloutPath,
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-11-25T00:00:00.000Z',
          payload: {
            id: 'sess-1', session_id: 'sess-1', cli_version: '0.171.0', cwd: workspace,
            base_instructions: 'BASE_INSTRUCTIONS_SECRET_TEXT',
          },
        }),
        JSON.stringify({
          type: 'turn_context',
          timestamp: '2026-11-25T00:01:00.000Z',
          payload: { turn_id: 't1', model: 'gpt-5.4', effort: 'high', disabled_plugin_ids: ['demo@market'] },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-11-25T00:01:05.000Z',
          payload: {
            type: 'additional_tools',
            tools: [
              {
                type: 'namespace',
                name: 'mcp__alpha',
                tools: [
                  { name: 'search_a', parameters: dupSchema },
                  { name: 'search_b', parameters: dupSchema },
                ],
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-11-25T00:01:10.000Z',
          payload: { type: 'function_call', call_id: 'c1', namespace: 'mcp__alpha', name: 'search_a', arguments: '{"secret":"TOOL_ARG_SECRET"}' },
        }),
        // Duplicate call_id (must be deduplicated to 1 invocation!)
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-11-25T00:01:11.000Z',
          payload: { type: 'function_call', call_id: 'c1', namespace: 'mcp__alpha', name: 'search_a' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-11-25T00:01:15.000Z',
          payload: { type: 'custom_tool_call', call_id: 'c2', name: 'exec' },
        }),
      ].join('\n') + '\n'
    );

    const beforeState = hashDirState(tmp);
    const fixedNow = () => Date.parse('2026-11-25T01:00:00.000Z');
    const report = await runHarnessAudit({
      claudeContext: {enabled: false}, codexContext: {enabled: false},
      providers: ['codex'],
      workspace,
      vscodeWorkspaceTrusted: false, // Deliberately distinct from Codex harness trust = 'trusted'!
      codexHome,
      homeDir: home,
      managedCodexDirs: [managed],
      env: { OPENAI_BASE_URL: 'https://env-secret-should-not-appear.local/key' },
      nowMs: fixedNow,
    });
    const afterState = hashDirState(tmp);

    // 1. Strict read-only invariance
    assert.deepEqual(afterState, beforeState);

    // 2. Separate VS Code trust vs Codex harness trust
    assert.equal(report.workspace.vscodeWorkspaceTrusted, false);
    const codex = report.providers.codex!;
    assert.equal(codex.harnessTrust.status, 'trusted');
    assert.equal(codex.harnessTrust.declaredValue, 'trusted');
    assert.equal(codex.harnessVersion, '0.171.0');

    // 3. Routing & env var name only (never value)
    const routing = codex.inventory.find((c) => c.category === 'provider_routing')!;
    const rd = routing.details as ProviderRoutingDetails;
    assert.equal(rd.configuredModel, 'gpt-5.4-mini');
    assert.equal(rd.approvalPolicy, 'never'); // managed precedence
    assert.equal(rd.customEndpoint?.origin, 'https://api.proxy.local:9000');
    assert.deepEqual(rd.routingEnvVarNames, ['OPENAI_BASE_URL']);
    assert.equal(rd.runtimeObservedModel, 'gpt-5.4');

    // 4. Plugin & child components linked without losing originPluginId + runtimeDisabled observed
    const plug = codex.inventory.find((c) => c.category === 'plugin' && c.name === 'demo@market')!;
    const pd = plug.details as PluginDetails;
    assert.equal(pd.runtimeDisabled, true);
    assert.equal(pd.providedComponentIds.skills.length, 1);
    assert.equal(pd.providedComponentIds.mcpServers.length, 1);
    assert.equal(codex.footprint.declaredConfiguration.pluginProvidedComponents, 2);

    // 5. Symlink deduplication in staticFilesystem & external symlink boundary respected
    if (createdSymlink) {
      assert.equal(codex.footprint.staticFilesystem.symlinkEntriesCount >= 2, true);
      assert.equal(codex.footprint.staticFilesystem.externalSymlinkCount, 1);
      assert.ok(codex.diagnostics.some((d) => d.code === 'external_symlink_boundary'));
      // Shared symlink pointing to the exact same canonicalPath MUST NOT be misclassified as duplicate or overlap!
      const sharedSkillOverlaps = codex.overlaps.filter((o) =>
        o.componentIds.some((id) => id.includes('shared-skill'))
      );
      assert.equal(sharedSkillOverlaps.length, 0);
      // Companion file bytes kept separate from skill main SKILL.md bytes
      assert.equal(codex.footprint.staticFilesystem.skillCompanionFilesBytes, Buffer.byteLength('companion data 12345', 'utf8'));
    }

    // 6. YAML unsupported construct emitted explicit diagnostic
    assert.ok(codex.diagnostics.some((d) => d.code === 'yaml_frontmatter_unsupported'));

    // 7. Overlaps: exact_content_duplicate (AGENTS.md), verified_structural_equivalence (plain_a/plain_b + runtime tool schemas),
    //    partial_overlap (alpha with omitted args/env NEVER classified as verified_structural_equivalence!), possible_override (AGENTS.override.md / collide-skill)
    assert.ok(codex.overlaps.some((o) => o.kind === 'exact_content_duplicate' && o.category === 'instruction_file'));
    assert.ok(
      codex.overlaps.some(
        (o) =>
          o.kind === 'verified_structural_equivalence' &&
          o.category === 'mcp_server' &&
          o.componentIds.some((id) => id.includes('plain_a'))
      )
    );
    assert.ok(
      codex.overlaps.some(
        (o) =>
          o.kind === 'partial_overlap' &&
          o.projectionScope === 'observable_sanitized_projection_only' &&
          o.componentIds.every((id) => id.includes('alpha'))
      )
    );
    assert.equal(
      codex.overlaps.some(
        (o) =>
          o.kind === 'verified_structural_equivalence' &&
          o.category === 'mcp_server' &&
          o.componentIds.some((id) => id.includes('alpha'))
      ),
      false
    );
    assert.ok(codex.overlaps.some((o) => o.kind === 'verified_structural_equivalence' && o.category === 'runtime_tool'));
    assert.ok(codex.overlaps.some((o) => o.kind === 'possible_override' && o.category === 'instruction_file'));
    assert.ok(codex.overlaps.some((o) => o.kind === 'identifier_collision' && o.category === 'skill' && o.componentIds.some((id) => id.includes('same-name'))));

    // 8. Runtime deduplication & footprint
    const searchA = codex.runtime.invokedTools.find((t) => t.name === 'search_a');
    assert.equal(searchA?.invocationCount, 1);
    assert.equal(searchA?.attribution.kind, 'mcp_prefix_match');
    assert.equal(searchA?.attribution.mcpServer, 'alpha');
    const execTool = codex.runtime.invokedTools.find((t) => t.name === 'exec');
    assert.equal(execTool?.attribution.kind, 'unattributed');
    assert.equal(codex.footprint.observedRuntime.codexAdditionalToolsCount, 2);
    assert.equal(codex.footprint.observedRuntime.codexBaseInstructionsBytes, Buffer.byteLength('BASE_INSTRUCTIONS_SECRET_TEXT', 'utf8'));
    assert.equal(codex.footprint.observedRuntime.tokenAttribution.status, 'unavailable');

    // 9. Hook trust detected without exporting trusted_hash
    const stopHook = codex.inventory.find((c) => c.category === 'hook' && (c.details as HookDetails).event === 'Stop')!;
    assert.equal((stopHook.details as HookDetails).codexTrusted, true);
    assert.equal((stopHook.details as HookDetails).actionExecutableBasename, 'node');

    // 10. Security: ZERO secrets, raw args, env values, instruction prose, or internal hashes in JSON or Markdown
    const jsonText = formatAuditReportJson(report);
    const mdText = formatAuditReportMarkdown(report);
    for (const forbidden of [
      'SUPER_SECRET_CODEX_TOKEN',
      'SUPER_SECRET_ENV_VAL',
      'EXTERNAL_SECRET_PROSE',
      'SECRET_QUERY',
      'ARG_SECRET_123',
      'SECRET_MCP_ARG',
      'SECRET_ENV_VALUE_999',
      'SECRET_HOOK_ARG',
      'NEVER_EXPORT_THIS_HASH',
      'PRIVATE_INSTRUCTION_BODY_NEVER_EXPORT',
      'SKILL_PROSE_NEVER_EXPORT',
      'AGENT_PROMPT_NEVER_EXPORT',
      'BASE_INSTRUCTIONS_SECRET_TEXT',
      'TOOL_ARG_SECRET',
      'env-secret-should-not-appear',
      'internalContentSha256',
    ]) {
      assert.equal(jsonText.includes(forbidden), false, `JSON leaked forbidden string: ${forbidden}`);
      assert.equal(mdText.includes(forbidden), false, `Markdown leaked forbidden string: ${forbidden}`);
    }

    // 11. Determinism across repeated runs (zero state accumulation)
    const report2 = await runHarnessAudit({
      claudeContext: {enabled: false}, codexContext: {enabled: false},
      providers: ['codex'],
      workspace,
      vscodeWorkspaceTrusted: false,
      codexHome,
      homeDir: home,
      managedCodexDirs: [managed],
      env: { OPENAI_BASE_URL: 'https://env-secret-should-not-appear.local/key' },
      nowMs: fixedNow,
    });
    assert.equal(formatAuditReportJson(report2), jsonText);
    assert.equal(formatAuditReportMarkdown(report2), mdText);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Claude Code static + runtime audit: shapeHash vs API requests, deferred/placeholder tools, deduplication, attribution, and Markdown injection defense', async () => {
  const tmp = mkTmp('sentra-audit-claude-');
  const home = path.join(tmp, 'home');
  const claudeDir = path.join(home, '.claude');
  const claudeJson = path.join(home, '.claude.json');
  const workspace = path.join(tmp, 'proj');
  const managed = path.join(tmp, 'managed-claude');

  try {
    writeFile(path.join(claudeDir, '.credentials.json'), '{"oauth":"SECRET_CLAUDE_OAUTH"}');
    writeFile(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        model: 'claude-sonnet-4-5',
        effortLevel: 'high',
        env: { ANTHROPIC_API_KEY: 'SECRET_ANTHROPIC_KEY', ANTHROPIC_BASE_URL: 'https://u:p@claude.proxy.test/v1?x=1' },
        enabledPlugins: { 'plug-a@market': true },
        hooks: {
          Stop: [{ matcher: 'end|inject\n# FAKE HEADING', hooks: [{ type: 'command', command: 'python C:\\h\\stop_check.py --token=SECRET_PY_TOKEN' }] }],
        },
      })
    );
    writeFile(
      claudeJson,
      JSON.stringify({
        oauthAccount: { email: 'PRIVATE_EMAIL@example.com' },
        userID: 'PRIVATE_USER_ID',
        mcpServers: {
          user_mcp: { command: 'npx', args: ['-y', 'demo-mcp', '--api-key=SECRET_NPX_KEY'] },
        },
        projects: {
          [workspace]: {
            hasTrustDialogAccepted: true,
            enabledMcpjsonServers: ['ws_mcp_enabled'],
            disabledMcpjsonServers: ['ws_mcp_disabled'],
          },
        },
      })
    );
    writeFile(
      path.join(workspace, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          ws_mcp_enabled: { url: 'https://mcp.local' },
          ws_mcp_disabled: { url: 'https://disabled.local' },
          ws_mcp_unknown: { url: 'https://unknown.local' },
        },
      })
    );
    writeFile(path.join(claudeDir, 'CLAUDE.md'), '# Global Claude\nSECRET_CLAUDE_MD_TEXT\n');
    writeFile(path.join(workspace, '.claude', 'rules', 'ts.md'), '---\npaths:\n  - "src/**/*.ts"\n---\nTS rules\n');
    writeFile(path.join(claudeDir, 'skills', 'audit-skill', 'SKILL.md'), '---\nname: audit-skill\n---\nSkill text\n');
    writeFile(path.join(claudeDir, 'agents', 'finder.md'), '---\nname: finder\nmodel: haiku\ntools: Read, Grep\n---\nAgent body\n');

    // Installed plugin inside ~/.claude/plugins/cache
    const plugInstall = path.join(claudeDir, 'plugins', 'cache', 'market', 'plug-a', '2.0.0');
    writeFile(
      path.join(claudeDir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'plug-a@market': [{ version: '2.0.0', installPath: plugInstall }] } })
    );
    writeFile(path.join(plugInstall, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'plug-a', version: '2.0.0' }));
    writeFile(path.join(plugInstall, 'skills', 'plug-sk', 'SKILL.md'), '---\nname: plug-sk\n---\nPlug skill\n');

    // Runtime transcript with 2 distinct shapes referenced by 3 API requests (1 shape reused twice!),
    // deferred tool + DeferredToolPlaceholder, duplicate streaming tool_use (same toolUseId),
    // tools-used cross-check, duplicate stop_hook_summary uuid, and subagent_meta.
    const txDir = path.join(claudeDir, 'projects', 'proj-slug');
    const txPath = path.join(txDir, 'sess-c1.jsonl');
    const subMetaPath = path.join(txDir, 'sess-c1', 'subagents', 'agent-sub1.meta.json');
    const shape1Tools = [
      { name: 'Read', input_schema: { type: 'object', properties: { file: { type: 'string' } } } },
      { name: 'mcp__ws_mcp_enabled__query', defer_loading: true, input_schema: { type: 'object', properties: { q: { type: 'string' } } } },
      { name: 'DeferredToolPlaceholder', defer_loading: true, input_schema: { type: 'object' } },
    ];
    const shape2Tools = [
      ...shape1Tools,
      { name: 'Bash', input_schema: { type: 'object', properties: { cmd: { type: 'string' } } } },
    ];

    writeFile(
      txPath,
      [
        JSON.stringify({ type: 'user', sessionId: 'sess-c1', uuid: 'u1', cwd: workspace, version: '2.1.330', timestamp: '2026-11-24T10:00:00.000Z', message: { content: 'SECRET_USER_PROMPT' } }),
        JSON.stringify({ type: 'api-request-shape', sessionId: 'sess-c1', shapeHash: 'sh-1', timestamp: '2026-11-24T10:00:01.000Z', shape: { system: ['SYSTEM_PROMPT_SECRET_1', 'SYSTEM_PROMPT_SECRET_2'], tools: shape1Tools } }),
        JSON.stringify({ type: 'api-request-shape', sessionId: 'sess-c1', shapeHash: 'sh-2', timestamp: '2026-11-24T10:01:00.000Z', shape: { system: ['SYSTEM_PROMPT_SECRET_1'], tools: shape2Tools } }),
        // 3 unique API requests: 2 referencing sh-1, 1 referencing sh-2, plus 1 duplicate req-1
        JSON.stringify({ type: 'api-request', id: 'req-1', sessionId: 'sess-c1', shapeHash: 'sh-1', timestamp: '2026-11-24T10:00:02.000Z', params: { model: 'claude-sonnet-4-5', context_management: { enabled: true } } }),
        JSON.stringify({ type: 'api-request', id: 'req-1', sessionId: 'sess-c1', shapeHash: 'sh-1', timestamp: '2026-11-24T10:00:02.000Z' }),
        JSON.stringify({ type: 'api-request', id: 'req-2', sessionId: 'sess-c1', shapeHash: 'sh-1', timestamp: '2026-11-24T10:00:30.000Z' }),
        JSON.stringify({ type: 'api-request', id: 'req-3', sessionId: 'sess-c1', shapeHash: 'sh-2', timestamp: '2026-11-24T10:01:05.000Z' }),
        // Streaming duplicate tool_use (same id tu-1) -> must count as 1 invocation!
        JSON.stringify({
          type: 'assistant', sessionId: 'sess-c1', uuid: 'a1', requestId: 'req-1', timestamp: '2026-11-24T10:00:05.000Z',
          attributionMcpServer: 'ws_mcp_enabled', attributionSkill: 'audit-skill', attributionPlugin: 'plug-a@market',
          message: { id: 'm1', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 'tu-1', name: 'mcp__ws_mcp_enabled__query', input: { secret: 'SECRET_TOOL_INPUT' } }], usage: { input_tokens: 100, output_tokens: 20 } },
        }),
        JSON.stringify({
          type: 'assistant', sessionId: 'sess-c1', uuid: 'a2', requestId: 'req-1', timestamp: '2026-11-24T10:00:06.000Z',
          attributionMcpServer: 'ws_mcp_enabled',
          message: { id: 'm1', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 'tu-1', name: 'mcp__ws_mcp_enabled__query' }], usage: { input_tokens: 100, output_tokens: 40 } },
        }),
        JSON.stringify({ type: 'tools-used', sessionId: 'sess-c1', tools: ['mcp__ws_mcp_enabled__query', 'Read'] }),
        JSON.stringify({ type: 'system', subtype: 'stop_hook_summary', sessionId: 'sess-c1', uuid: 'hk-1', timestamp: '2026-11-24T10:01:10.000Z', hookCount: 1, hookInfos: [{ command: 'python C:\\h\\stop_check.py --secret=SECRET_STOP', durationMs: 12 }], hookErrors: [], preventedContinuation: false }),
        // Duplicate uuid hk-1 -> must deduplicate to 1 execution
        JSON.stringify({ type: 'system', subtype: 'stop_hook_summary', sessionId: 'sess-c1', uuid: 'hk-1', timestamp: '2026-11-24T10:01:10.000Z', hookCount: 1, hookInfos: [{ command: 'python C:\\h\\stop_check.py --secret=SECRET_STOP', durationMs: 12 }], hookErrors: [], preventedContinuation: false }),
      ].join('\n') + '\n'
    );
    writeFile(subMetaPath, JSON.stringify({ agentType: 'finder', model: 'haiku', isBuiltIn: false }));

    // Ensure settings.json has mtime strictly AFTER session lastActivityAt to verify configModifiedAfterSession
    const futureDate = new Date('2026-11-25T02:00:00.000Z');
    fs.utimesSync(path.join(claudeDir, 'settings.json'), futureDate, futureDate);

    const report = await runHarnessAudit({
      claudeContext: {enabled: false}, codexContext: {enabled: false},
      providers: ['claude'],
      workspace,
      vscodeWorkspaceTrusted: true,
      claudeConfigDir: claudeDir,
      claudeJsonPath: claudeJson,
      homeDir: home,
      managedClaudeDirs: [managed],
      checkPidLiveness: false,
      nowMs: () => Date.parse('2026-11-25T03:00:00.000Z'),
    });

    const claude = report.providers.claude!;
    assert.equal(claude.harnessVersion, '2.1.330');
    assert.equal(claude.harnessTrust.status, 'trusted');
    assert.equal(claude.runtime.configModifiedAfterSession, true);

    // .mcp.json enabled / disabled / unknown states strictly respected
    const wsEnabled = claude.inventory.find((c) => c.category === 'mcp_server' && c.name === 'ws_mcp_enabled')!;
    const wsDisabled = claude.inventory.find((c) => c.category === 'mcp_server' && c.name === 'ws_mcp_disabled')!;
    const wsUnknown = claude.inventory.find((c) => c.category === 'mcp_server' && c.name === 'ws_mcp_unknown')!;
    assert.equal(wsEnabled.lifecycle.enabled, 'enabled');
    assert.equal(wsEnabled.lifecycle.exposedToModel, 'deferred');
    assert.equal(wsEnabled.lifecycle.invokedInRuntime, 'observed');
    assert.equal(wsDisabled.lifecycle.enabled, 'disabled');
    assert.equal(wsUnknown.lifecycle.enabled, 'unknown');

    // Distinct shapes (2) vs API requests (3) & single-shape vs derived cumulative exposure bytes
    assert.equal(claude.runtime.distinctShapesCount, 2);
    assert.equal(claude.runtime.totalApiRequestsObserved, 3);
    assert.equal(claude.footprint.observedRuntime.exposedToolsEagerCount, 2); // Read + Bash in latest shape sh-2
    assert.equal(claude.footprint.observedRuntime.exposedToolsDeferredCount, 1);
    assert.equal(claude.footprint.observedRuntime.exposedToolsPlaceholderCount, 1);
    const readTool = claude.runtime.exposedTools.find((t) => t.name === 'Read')!;
    assert.equal(readTool.exposedInShapeCount, 2);
    assert.equal(readTool.exposedInRequestCount, 3); // 2 from sh-1 + 1 from sh-2
    const bashTool = claude.runtime.exposedTools.find((t) => t.name === 'Bash')!;
    assert.equal(bashTool.exposedInShapeCount, 1);
    assert.equal(bashTool.exposedInRequestCount, 1); // only sh-2
    const placeholder = claude.runtime.exposedTools.find((t) => t.name === 'DeferredToolPlaceholder')!;
    assert.deepEqual(placeholder.loadingModes, ['placeholder']);
    assert.equal(claude.footprint.observedRuntime.derivedCumulativeToolsExposureBytes?.provenance, 'derived');
    assert.equal(claude.footprint.observedRuntime.derivedCumulativeToolsExposureBytes?.matchedRequestsCount, 3);

    // Deduplicated tool_use (1, not 2) + tools-used kept separate as cross-check
    const invokedQ = claude.runtime.invokedTools.find((t) => t.name === 'mcp__ws_mcp_enabled__query')!;
    assert.equal(invokedQ.invocationCount, 1);
    assert.equal(invokedQ.inToolsUsedCrossCheck, true);
    assert.equal(invokedQ.attribution.kind, 'native_attribution');
    assert.deepEqual(claude.runtime.toolsUsedCrossCheck, ['Read', 'mcp__ws_mcp_enabled__query']);

    // Deduplicated stop_hook_summary (1 execution, not 2)
    assert.equal(claude.runtime.hookExecutions.length, 1);
    assert.equal(claude.runtime.hookExecutions[0]!.executionCount, 1);
    assert.equal(claude.runtime.hookExecutions[0]!.executableBasename, 'python');

    // Static agent definition linked to observed subagent spawn
    const finder = claude.inventory.find((c) => c.category === 'agent' && c.name === 'finder')!;
    assert.equal((finder.details as AgentDetails).definitionOrigin, 'static_definition');
    assert.equal((finder.details as AgentDetails).observedSpawnCount, 1);
    assert.equal(finder.lifecycle.invokedInRuntime, 'observed');

    // Skill attributed via native attributionSkill
    const sk = claude.inventory.find((c) => c.category === 'skill' && c.name === 'audit-skill')!;
    assert.equal((sk.details as SkillDetails).invocationCount, 1);
    assert.equal(sk.lifecycle.invokedInRuntime, 'observed');

    // JSON/Markdown coherence, zero secret leaks, and Markdown injection neutralized
    const jsonText = formatAuditReportJson(report);
    const mdText = formatAuditReportMarkdown(report);
    assert.equal(mdText.includes('\n# FAKE HEADING'), false);
    assert.ok(mdText.includes('Sentra Harness Audit Report'));
    assert.ok(mdText.includes('ws_mcp_enabled'));
    const unmatched = JSON.parse(jsonText).providers.claude.recentUtilization.unmatchedExposedTools;
    assert.ok(unmatched.includes('Bash'));
    assert.ok(!unmatched.includes('DeferredToolPlaceholder'));
    assert.ok(!unmatched.includes('mcp__ws_mcp_enabled__query'));
    for (const forbidden of [
      'SECRET_CLAUDE_OAUTH',
      'SECRET_ANTHROPIC_KEY',
      'SECRET_PY_TOKEN',
      'PRIVATE_EMAIL@example.com',
      'PRIVATE_USER_ID',
      'SECRET_NPX_KEY',
      'SECRET_CLAUDE_MD_TEXT',
      'SECRET_USER_PROMPT',
      'SYSTEM_PROMPT_SECRET_1',
      'SECRET_TOOL_INPUT',
      'SECRET_STOP',
    ]) {
      assert.equal(jsonText.includes(forbidden), false, `JSON leaked: ${forbidden}`);
      assert.equal(mdText.includes(forbidden), false, `Markdown leaked: ${forbidden}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Static audit works cleanly when no runtime sessions exist and handles malformed configs gracefully', async () => {
  const tmp = mkTmp('sentra-audit-nosession-');
  const home = path.join(tmp, 'home');
  const codexHome = path.join(home, '.codex');
  const claudeDir = path.join(home, '.claude');
  const claudeJson = path.join(home, '.claude.json');

  try {
    writeFile(path.join(codexHome, 'config.toml'), '[invalid toml ===\n');
    writeFile(path.join(claudeDir, 'settings.json'), '{not valid json');
    writeFile(path.join(codexHome, 'AGENTS.md'), '# Only static instructions\n');
    writeFile(path.join(claudeDir, 'CLAUDE.md'), '# Only static claude instructions\n');

    const report = await runHarnessAudit({
      claudeContext: {enabled: false}, codexContext: {enabled: false},
      env: {},
      codexHome,
      claudeConfigDir: claudeDir,
      claudeJsonPath: claudeJson,
      homeDir: home,
      managedCodexDirs: [],
      managedClaudeDirs: [],
    });

    assert.equal(report.workspace.status, 'none');
    assert.equal(report.providers.codex?.runtime.status, 'no_session');
    assert.equal(report.providers.claude?.runtime.status, 'no_session');
    assert.equal(report.providers.codex?.footprint.observedRuntime.provenance, 'unavailable');
    assert.equal(report.providers.claude?.footprint.observedRuntime.provenance, 'unavailable');
    assert.ok(report.providers.codex?.diagnostics.some((d) => d.code === 'toml_parse_error'));
    assert.ok(report.providers.claude?.diagnostics.some((d) => d.code === 'json_parse_error'));
    assert.equal(report.providers.codex?.inventory.length, 1);
    assert.equal(report.providers.claude?.inventory.length, 1);

    const md = formatAuditReportMarkdown(report);
    const json = formatAuditReportJson(report);
    assert.doesNotThrow(() => JSON.parse(json));
    assert.ok(md.includes('no_session'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Security boundaries: prefix collisions, symlinked roots, sensitive symlink targets, and circular symlinks', async () => {
  const tmp = mkTmp('sentra-audit-sec-');
  const home = path.join(tmp, 'home');
  const codexHome = path.join(home, '.codex');
  const outside = path.join(tmp, 'home-sibling-outside');
  const ws = path.join(tmp, 'ws');

  try {
    // Prefix-collision sibling directory MUST NOT match authorized root
    assert.equal(isPathWithinRoot(path.join(outside, 'secret.md'), home), false);
    assert.equal(isPathWithinRoot(path.join(home, 'nested', 'ok.md'), home), true);

    writeFile(path.join(outside, 'secret.txt'), 'OUTSIDE_SECRET_CONTENT');
    writeFile(path.join(codexHome, 'auth.json'), '{"token":"CRED_TARGET_SECRET"}');
    writeFile(path.join(ws, 'AGENTS.md'), 'See @../home-sibling-outside/secret.txt\n');

    // A symlinked authorized root MUST NOT silently add its external realpath to authorizedRoots
    const symlinkRoot = path.join(tmp, 'symlink-root');
    let symlinksSupported = false;
    try {
      fs.symlinkSync(outside, symlinkRoot, 'junction');
      symlinksSupported = true;
    } catch {
      symlinksSupported = false;
    }
    if (symlinksSupported) {
      const roots = await resolveAuthorizedRoots([symlinkRoot]);
      const realOutside = fs.realpathSync(outside);
      assert.equal(roots.some((r) => isPathWithinRoot(realOutside, r)), false);

      // Two untraversed external symlinks with the same skill name across ~/.codex/skills and ~/.agents/skills
      // MUST NOT produce a false-positive `identifier_collision` claiming distinct definitions.
      fs.mkdirSync(path.join(codexHome, 'skills'), { recursive: true });
      fs.mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true });
      fs.symlinkSync(outside, path.join(codexHome, 'skills', 'ext-dup'), 'junction');
      fs.symlinkSync(outside, path.join(home, '.agents', 'skills', 'ext-dup'), 'junction');

      // Symlink masquerading as AGENTS.md pointing to auth.json MUST be blocked by post-realpath denylist
      try {
        fs.symlinkSync(path.join(codexHome, 'auth.json'), path.join(codexHome, 'AGENTS.md'), 'file');
      } catch {
        // File symlinks may require elevated privilege on some Windows configs; skip only file symlink subcheck.
      }
    }

    // Circular symlink inside a skill directory must terminate cleanly
    const circSkill = path.join(codexHome, 'skills', 'circ');
    writeFile(path.join(circSkill, 'SKILL.md'), '---\nname: circ\n---\nSafe body\n');
    try {
      fs.symlinkSync(circSkill, path.join(circSkill, 'loop'), 'junction');
    } catch {
      // Ignore if junctions unsupported.
    }

    const report = await runHarnessAudit({
      claudeContext: {enabled: false}, codexContext: {enabled: false},
      providers: ['codex'],
      workspace: ws,
      codexHome,
      homeDir: home,
      managedCodexDirs: [],
    });
    const json = formatAuditReportJson(report);
    assert.equal(json.includes('OUTSIDE_SECRET_CONTENT'), false);
    assert.equal(json.includes('CRED_TARGET_SECRET'), false);
    // Instruction reference outside authorized roots must be flagged as withinAuthorizedRoot: false
    const wsInstr = report.providers.codex!.inventory.find((c) => c.category === 'instruction_file' && c.scope === 'workspace')!;
    const refs = (wsInstr.details as { references: Array<{ withinAuthorizedRoot: boolean; exists?: boolean }> }).references;
    assert.equal(refs[0]?.withinAuthorizedRoot, false);
    assert.equal(refs[0]?.exists, undefined);
    assert.equal(
      report.providers.codex!.overlaps.some((o) => o.kind === 'identifier_collision' && o.componentIds.some((id) => id.includes('ext-dup'))),
      false
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Workspace mismatch runtime is NOT silently correlated to workspace config; cached-only multi-version plugin & ambiguous MCP prefix handled conservatively', async () => {
  const tmp = mkTmp('sentra-audit-mismatch-');
  const home = path.join(tmp, 'home');
  const codexHome = path.join(home, '.codex');
  const wsRequested = path.join(tmp, 'ws-requested');
  const wsOther = path.join(tmp, 'ws-other');

  try {
    // Ambiguous MCP server names (`a` and `a__b`) + multi-version cached-only plugin NOT declared in config.toml
    writeFile(
      path.join(codexHome, 'config.toml'),
      [
        '[mcp_servers.a]',
        'url = "https://a.local"',
        '[mcp_servers.a__b]',
        'url = "https://ab.local"',
      ].join('\n')
    );
    writeFile(
      path.join(wsRequested, '.codex', 'config.toml'),
      '[mcp_servers.ws_only]\nurl = "https://ws.local"\n'
    );
    writeFile(path.join(codexHome, 'plugins', 'cache', 'mp', 'cached_plug', '1.0.0', 'plugin.json'), '{"name":"cached_plug","version":"1.0.0"}');
    writeFile(path.join(codexHome, 'plugins', 'cache', 'mp', 'cached_plug', '2.0.0', 'plugin.json'), '{"name":"cached_plug","version":"2.0.0"}');

    // Only rollout exists for wsOther (NOT wsRequested)
    writeFile(
      path.join(codexHome, 'sessions', '2026', '11', '25', 'rollout-other.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-11-25T00:00:00.000Z', payload: { id: 'sess-other', session_id: 'sess-other', cwd: wsOther } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-11-25T00:01:00.000Z', payload: { type: 'function_call', call_id: 'c1', name: 'mcp__a__b__run' } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-11-25T00:01:05.000Z', payload: { type: 'function_call', call_id: 'c2', name: 'mcp__ws_only__ping' } }),
      ].join('\n') + '\n'
    );

    const report = await runHarnessAudit({
      claudeContext: {enabled: false}, codexContext: {enabled: false},
      providers: ['codex'],
      workspace: wsRequested,
      codexHome,
      homeDir: home,
      managedCodexDirs: [],
    });
    const codex = report.providers.codex!;

    // 1. Workspace mismatch explicitly flagged and workspace-scoped MCP NOT correlated to foreign session
    assert.equal(codex.runtime.workspaceMatch, 'mismatched');
    const wsMcp = codex.inventory.find((c) => c.category === 'mcp_server' && c.name === 'ws_only')!;
    assert.equal(wsMcp.lifecycle.invokedInRuntime, 'unknown');
    assert.ok(wsMcp.uncertainties?.includes('runtime_session_workspace_mismatch'));

    // 2. Ambiguous prefix (`mcp__a__b__run` matches both `a` and `a__b`) remains unattributed
    const ambigTool = codex.runtime.invokedTools.find((t) => t.name === 'mcp__a__b__run')!;
    assert.equal(ambigTool.attribution.kind, 'unattributed');

    // 3. Cached-only multi-version plugin is NOT marked installed:'yes' and reports cachedVersions
    const plug = codex.inventory.find((c) => c.category === 'plugin' && c.name === 'cached_plug@mp')!;
    const pd = plug.details as PluginDetails;
    assert.equal(pd.installState, 'cached_only');
    assert.equal(plug.lifecycle.installed, 'unknown');
    assert.equal(plug.lifecycle.declared, false);
    assert.deepEqual(pd.cachedVersions, ['2.0.0', '1.0.0']);
    assert.ok(plug.uncertainties?.includes('multiple_cached_versions_present'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('extractAuditDetails stays disabled by default in Codex and Claude parsers (zero Observatory overhead)', () => {
  const srcRef = { path: '/tmp/r.jsonl', logicalKey: 'k', kind: 'rollout', compressed: false, generation: 1 };
  const pos = { kind: 'byte_range' as const, byteOffset: 0, byteLength: 10, lineNumber: 1 };

  const codexDefault = parseCodexRolloutRecord(
    {
      type: 'session_meta',
      payload: { id: 's1', session_id: 's1', base_instructions: 'long base instructions' },
    },
    srcRef,
    pos,
    {}
  );
  assert.equal(codexDefault.observations[0]?.payload.baseInstructionsBytes, undefined);

  const codexToolsDefault = parseCodexRolloutRecord(
    {
      type: 'response_item',
      payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'ns', tools: [{ name: 't1', parameters: { type: 'object' } }] }] },
    },
    srcRef,
    pos,
    {}
  );
  assert.equal(codexToolsDefault.observations[0]?.payload.toolDetails, undefined);
  assert.equal(codexToolsDefault.observations[0]?.payload.totalSchemaBytes, undefined);

  const claudeShapeDefault = parseClaudeTranscriptRecord(
    {
      type: 'api-request-shape',
      sessionId: 'c1',
      shapeHash: 'h1',
      shape: { system: ['sys prompt'], tools: [{ name: 'Read', input_schema: { type: 'object' } }] },
    },
    srcRef,
    pos,
    {}
  );
  assert.equal(claudeShapeDefault.observations[0]?.payload.tools, undefined);
  assert.equal(claudeShapeDefault.observations[0]?.payload.toolsTotalBytes, undefined);
  assert.equal(claudeShapeDefault.observations[0]?.payload.systemBlockBytes, undefined);

  const claudeReqDefault = parseClaudeTranscriptRecord(
    {
      type: 'api-request',
      id: 'r1',
      sessionId: 'c1',
      shapeHash: 'h1',
      params: { model: 'claude-sonnet-4-5', max_tokens: 4096 },
    },
    srcRef,
    pos,
    {}
  );
  assert.equal(claudeReqDefault.observations[0]?.payload.routingParams, undefined);
});

test('Concurrent runHarnessAudit calls with different options remain isolated and deterministic', async () => {
  const tmp = mkTmp('sentra-audit-conc-');
  const wsA = path.join(tmp, 'wsA');
  const wsB = path.join(tmp, 'wsB');
  const codexHome = path.join(tmp, '.codex');
  try {
    writeFile(path.join(wsA, 'AGENTS.md'), '# A\n');
    writeFile(path.join(wsB, 'AGENTS.md'), '# B longer instructions\n');
    const [repA, repB] = await Promise.all([
      runHarnessAudit({
      claudeContext: {enabled: false}, codexContext: {enabled: false}, providers: ['codex'], workspace: wsA, codexHome, homeDir: tmp, managedCodexDirs: [] }),
      runHarnessAudit({
      claudeContext: {enabled: false}, codexContext: {enabled: false}, providers: ['codex'], workspace: wsB, codexHome, homeDir: tmp, managedCodexDirs: [] }),
    ]);
    assert.equal(repA.providers.codex?.footprint.staticFilesystem.uniqueFileBytes, Buffer.byteLength('# A\n', 'utf8'));
    assert.equal(repB.providers.codex?.footprint.staticFilesystem.uniqueFileBytes, Buffer.byteLength('# B longer instructions\n', 'utf8'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Markdown formatter preserves 6 sections, exposes startup coverage and aggregates diagnostics deterministically', async () => {
  const tmp = mkTmp('sentra-audit-compact-md-');
  const codexHome = path.join(tmp, '.codex');
  const ws = path.join(tmp, 'ws');
  try {
    // 25 bulk static skills (not involved in overlaps or runtime) + 1 workspace instruction file + 5 invalid YAML skills
    for (let i = 0; i < 25; i += 1) {
      writeFile(path.join(codexHome, 'skills', `bulk-skill-${i}`, 'SKILL.md'), `---\nname: bulk-skill-${i}\n---\nbody\n`);
    }
    for (let i = 0; i < 5; i += 1) {
      writeFile(path.join(codexHome, 'skills', `yaml-err-${i}`, 'SKILL.md'), `---\nname: yaml-err-${i}\ndesc: |\n  multiline\n---\nbody\n`);
    }
    writeFile(path.join(ws, 'AGENTS.md'), '# Project instructions\n');

    const report = await runHarnessAudit({
      claudeContext: {enabled: false}, codexContext: {enabled: false},
      providers: ['codex'],
      workspace: ws,
      codexHome,
      homeDir: tmp,
      managedCodexDirs: [],
      nowMs: () => 1_760_000_000_000,
    });

    const md = formatAuditReportMarkdown(report);
    const md2 = formatAuditReportMarkdown(report);
    assert.equal(md, md2, 'Compact Markdown output must be strictly deterministic');

    for (const heading of [
      '## 01 / Configuration Overview',
      '## 02 / Context Footprint',
      '## 03 / Runtime Exposure & Utilization',
      '## 04 / Structural Findings',
      '## 05 / Relevant Components',
      '## 06 / Coverage & Limitations',
    ]) {
      assert.ok(md.includes(heading), `Missing required section: ${heading}`);
    }

    const current = report.providers.codex!.configuredStartup!;
    const missing = current.rows.find(row => row.category === 'skills')!.unquantifiedComponentIds;
    assert.ok(missing.some(id => id.endsWith(':bulk-skill-12')), 'Missing metadata must remain explicit in startup coverage');
    assert.match(md, /bulk-skill-12.*N\/A/);
    const relevant = md.split('## 05 / Relevant Components')[1]!.split('## 06 / Coverage & Limitations')[0]!;
    assert.equal(relevant.includes('bulk-skill-12'), false, 'The selective inventory must not duplicate bulk components');
    assert.ok(formatAuditReportJson(report).includes('bulk-skill-12'), 'Full inventory must remain intact in JSON');
    // Core instruction file IS included in 05 / Relevant Components
    assert.ok(md.includes('AGENTS.md'), 'Core instruction file must be preserved in Relevant Components');
    // Repeated yaml_frontmatter_unsupported diagnostics (5) are aggregated into a single row with count 5
    assert.ok(md.includes('`yaml_frontmatter_unsupported` | 5 |'), 'Repeated diagnostics must be aggregated with cardinality');
    // No runtime session -> explicit no_session status without crashing
    assert.ok(md.includes('`no_session`'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
