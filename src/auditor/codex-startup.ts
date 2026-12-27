import { asObj, asStr } from '../acquisition/types.js';
import { createEmptyState } from '../core/model.js';
import { reconcileObservations } from '../core/reconcile.js';
import { parseCodexRolloutRecord, type CodexParseContext } from '../providers/codex/parser.js';
import type { ParsedLineRecord } from '../acquisition/jsonl-reader.js';
import type { JsonObject, ObservationEnvelope, SourceRef } from '../acquisition/types.js';
import { captureFirstObservedInput } from './context.js';
import type { AuditComponent, CodexStartup, SkillDetails } from './types.js';

// Read only the prefix of one rollout, in the existing audit pass. Never retain message text.
export function codexPrefix(skills: AuditComponent[]) {
  const ctx: CodexParseContext = { extractAuditDetails: true };
  const observations: ObservationEnvelope<JsonObject>[] = [];
  let records = 0;
  let base = 0;
  let instructions = 0;
  let catalog = 0;
  let developer = 0;
  let user = 0;
  const entries = new Map<string, number>();
  const size = (text: string) => [...text].length;

  function measureMessage(p: JsonObject) {
    if (p.type !== 'message' || !Array.isArray(p.content)) return;
    for (const part of p.content) {
      const text = asStr(asObj(part)?.text);
      if (!text) continue;
      if (p.role === 'user') {
        if (/^# AGENTS\.md instructions[^\n]*\n\s*<INSTRUCTIONS>/.test(text)) instructions += size(text);
        else user += size(text);
      } else if (p.role === 'developer') {
        // Base instructions may also be rendered as developer text. Keep them a separate alternative.
        developer += size(text);
        const header = /^### Available skills\r?\n/m.exec(text);
        if (!header) continue;
        const start = header.index + header[0].length;
        const end = text.indexOf('</skills_instructions>', start);
        if (end < 0) continue;
        const block = text.slice(start, end);
        catalog += size(block);
        for (const line of block.split('\n')) {
          if (!line.includes(' (file: ') || !/[/\\]SKILL\.md\)\s*$/.test(line)) continue;
          const name = /^- ([\w.:-]{1,256}): /.exec(line)?.[1];
          if (name) entries.set(name, entries.has(name) ? 0 : size(line));
        }
      }
    }
  }

  return (rec: ParsedLineRecord, ref: SourceRef): CodexStartup | 'skip' | undefined => {
    const record = asObj(rec.value);
    const p = asObj(record?.payload);
    if (!p || ++records > 256) return 'skip';
    if (record?.type === 'session_meta') {
      if (ctx.sessionId || p.parent_thread_id || p.forked_from_id || asObj(p.source)?.subagent) return 'skip';
      base = size(asStr(asObj(p.base_instructions)?.text ?? p.base_instructions) ?? '');
    } else if (!ctx.sessionId || record?.type === 'compacted' || p.type === 'token_count') {
      return 'skip';
    }
    if (record?.type === 'response_item') {
      measureMessage(p);
      return;
    }
    if (!['session_meta', 'turn_context', 'token_usage_record'].includes(asStr(record?.type) ?? '')) return;
    const parsed = parseCodexRolloutRecord(rec.value, ref, rec.position, ctx);
    observations.push(...parsed.observations);
    if (record?.type !== 'token_usage_record') return;

    const state = createEmptyState();
    reconcileObservations(state, undefined, observations);
    const first = captureFirstObservedInput(state, {
      provider: 'codex', sessionId: ctx.sessionId, reason: 'most_recent', ambiguous: false, candidates: [], sources: [],
    }, observations, 'no_workspace_filter');
    if (!first.tokens || !first.sessionId || first.observedAt === null || !Number.isFinite(new Date(first.observedAt).getTime())) return 'skip';
    const linked = [];
    for (const [name, codePoints] of entries) {
      const matches = skills.filter(c => matchesSkill(c, name));
      if (codePoints && matches.length === 1) linked.push({ componentId: matches[0]!.id, codePoints });
    }
    linked.sort((a, b) => b.codePoints - a.codePoints);
    const estimate = (n: number) => n ? Math.ceil(n / 4) : null;
    return {
      scope: 'recent_across_workspaces', sessionId: first.sessionId, observedAt: first.observedAt,
      inputTokens: first.tokens.input, model: first.model,
      method: 'unicode_codepoints_div_4',
      estimatedTokens: {
        skillCatalog: estimate(catalog), instructions: estimate(instructions),
        developerOther: estimate(developer - catalog), userOther: estimate(user),
      },
      baseInstructionsAlternative: estimate(base),
      catalogEntries: entries.size, linked,
    };
  };
}

export function matchesSkill(component: AuditComponent, name: string): boolean {
  if (component.category !== 'skill') return false;
  const id = (component.details as SkillDetails).skillId;
  const plugin = component.originPluginId?.replace(/^antigravity:plugin:[^:]+:/, '').split('@')[0];
  return name === id || name === component.name || (plugin !== undefined && name === plugin + ':' + id);
}
