import { z } from 'zod'

/**
 * One operational constraint the operator stated, recorded before any work starts.
 *
 * Alkaid already had the mandate (targets, action classes, strength) — a machine scope.
 * What it lacked was the operator's own words. A live engagement asked only "严禁删除",
 * and the commander re-read that as "GET only", which excluded a POST-based download
 * family and hid an arbitrary file read for 45 minutes. The mandate could not catch that
 * mistake because the mistake was an interpretation, not a scope violation.
 *
 * Borrowed from ARTEX (`agent/constraints.go` + its goal decomposer): constraints are
 * extracted verbatim-ish, made SELF-CONTAINED (no 指代词 — they are injected away from
 * the sentence that gave them meaning), never invented, and rendered ABOVE the
 * exploration heuristics so a declared boundary wins the tug-of-war.
 */
export const CONSTRAINT_KINDS = [
  'allow',
  'deny',
  /**
   * A limit the TARGET imposes on us: `Max 3 concurrent instances per team`, `submit at most
   * once per 10s`, `instance TTL 10800s`, `instances are destroyed at the session boundary`.
   * They are not the operator's wishes and not our inferences — they are platform facts, and
   * a live engagement discovered one of them by hitting `429 team_capacity_exceeded`.
   */
  'limit'
] as const
export type ConstraintKind = (typeof CONSTRAINT_KINDS)[number]

export const ConstraintSchema = z.object({
  id: z.string().regex(/^c\d{3,}$/, 'constraint id must be cNNN'),
  kind: z.enum(CONSTRAINT_KINDS),
  /** The constraint itself, self-contained: concrete hosts/paths, no pronouns. */
  text: z.string().min(1),
  /** `operator` when the words are the operator's; `commander` when derived from them. */
  source: z.enum(['operator', 'commander']).default('operator'),
  created_at: z.string().min(1)
})
export type Constraint = z.infer<typeof ConstraintSchema>

/** Pronouns that make a constraint meaningless once it is injected elsewhere. */
const PRONOUN = /(当前目标|当前站点|本站|该站|这个站|这个目标|上述目标|current target|this site|the target above)/i

/**
 * Is this constraint self-contained?
 *
 * The rendered block travels without the sentence it came from, so "只测当前目标" would
 * arrive meaningless. The tool warns rather than refuses: the commander may be quoting.
 */
export function constraintSelfContained(text: string): boolean {
  return !PRONOUN.test(String(text ?? ''))
}

/** Render constraints for a prompt or a board: the operator's boundary, first. */
export function renderConstraints(constraints: readonly Constraint[]): string {
  if (constraints.length === 0) return ''
  const allow = constraints.filter((c) => c.kind === 'allow').map((c) => `- ${c.text}`)
  const deny = constraints.filter((c) => c.kind === 'deny').map((c) => `- ${c.text}`)
  const limits = constraints.filter((c) => c.kind === 'limit').map((c) => `- ${c.text}`)
  const lines: string[] = ['## 操作员声明的操作约束（优先于任何探索启发式）']
  if (deny.length > 0) lines.push('禁止（deny）:', ...deny)
  if (allow.length > 0) lines.push('允许（allow）:', ...allow)
  // Platform limits are neither permission nor prohibition: they are physics. Keeping them in
  // their own block stops them from being read as "the operator said no".
  if (limits.length > 0) lines.push('目标施加的运行限制（limit · 不是授权，是物理事实）:', ...limits)
  lines.push(
    '这些是操作员的原话，不是建议：越界一次就可能让整场交战的结果作废。',
    '约束管的是"怎么做"，不改变 mandate 授权的"能对谁做什么"；两者冲突时取更窄的那个。'
  )
  return lines.join('\n')
}
