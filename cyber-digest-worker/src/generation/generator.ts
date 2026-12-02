import type { CyberEvent, Env } from '../types';
import { runJson } from './ai';
import { extractFacts, richness, sourceText, type FactSheet } from './facts';
import { buildWriterPrompt, sectionPlan, WRITER_RULES, type PostKind, type Section } from './plan';

export interface GeneratedPost {
  title: string;
  summary: string;
  content: string;
  tags: string[];
  /** Severity score shown on the site. Comes from feed CVSS data only; 0 means "not rated". */
  confidence_score: number;
}

export type Outcome =
  | { ok: true; post: GeneratedPost; plan: Section[]; grounding: string }
  | { ok: false; reason: string };

const GENERIC_TAGS = new Set(['cybersecurity', 'security', 'infosec', 'cyber', 'news', 'technology', 'vulnerability', 'threat', 'hacking']);

// House style: no em dashes anywhere. Commas read better than a dash the model chose.
export function scrubDashes(text: string): string {
  return text.replace(/\s*—\s*/g, ', ').replace(/\s+–\s+/g, ', ');
}

// The writer is only allowed a handful of tags. Rebuild the HTML from that allowlist with no attributes,
// so nothing executable or surprising is ever stored.
const WRITER_TAGS = new Set(['h2', 'p', 'ul', 'li', 'code', 'strong']);
export function sanitizeContent(html: string): string {
  const src = html.replace(/<\s*(script|style|iframe|object|embed|svg|math|template|noscript)\b[\s\S]*?(?:<\s*\/\s*\1\s*>|$)/gi, '');
  const text = (value: string) => value.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g;
  let out = '';
  let last = 0;
  for (let m = tag.exec(src); m; m = tag.exec(src)) {
    out += text(src.slice(last, m.index));
    last = tag.lastIndex;
    const name = m[2].toLowerCase();
    if (WRITER_TAGS.has(name)) out += `<${m[1]}${name}>`;
  }
  return out + text(src.slice(last));
}

const esc = (v: string) => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => scrubDashes(String(x ?? '')).trim()).filter(Boolean) : []);

// The model returns structured sections; the HTML is built here, so it is always valid and escaped.
export function buildHtml(sections: unknown): string {
  if (!Array.isArray(sections)) return '';
  return sections.map((raw) => {
    const sec = (raw ?? {}) as { heading?: unknown; paragraphs?: unknown; bullets?: unknown };
    const heading = scrubDashes(String(sec.heading ?? '')).trim();
    if (!heading) return '';
    const paragraphs = strings(sec.paragraphs).map((t) => `<p>${esc(t)}</p>`).join('');
    const bullets = strings(sec.bullets);
    return `<h2>${esc(heading)}</h2>${paragraphs}${bullets.length ? `<ul>${bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}`;
  }).join('');
}

export function cleanTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tags) {
    const tag = scrubDashes(String(t ?? '')).replace(/^#/, '').trim();
    const key = tag.toLowerCase();
    if (!tag || tag.length > 32 || GENERIC_TAGS.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out.slice(0, 5);
}

// Decides whether the facts can carry a post of this type. Returns a reason when they cannot.
export function notWorthPublishing(type: PostKind, sheets: FactSheet[]): string | null {
  const usable = sheets.filter((s) => s.relevant && s.what_happened.length >= 40);
  if (type === 'news') {
    const f = sheets[0];
    if (!f.relevant) return 'sources are not about a security event';
    if (f.what_happened.length < 60) return 'sources too thin to say what happened';
    if (richness(f) < 2) return `only ${richness(f)} concrete fact(s) available`;
  } else if (type === 'blog') {
    const f = sheets[0];
    if (!f.relevant || f.kind !== 'vulnerability') return 'not a vulnerability, so no explainer';
    if (!f.attack_vector && !f.impact) return 'sources do not say how the flaw works or what it allows';
    if (richness(f) < 3) return `only ${richness(f)} concrete fact(s) available`;
  } else if (usable.length < 2) {
    return 'fewer than two usable items for an analysis';
  }
  return null;
}

export async function generateContent(env: Env, events: CyberEvent[], type: PostKind): Promise<Outcome> {
  if (!events.length) return { ok: false, reason: 'no events' };

  // Step 1: extract facts. For an analysis, each item gets its own sheet.
  let sheets: FactSheet[];
  if (type === 'article') {
    const found: FactSheet[] = [];
    for (const e of events.slice(0, 3)) {
      const s = await extractFacts(env, [e]);
      if (s) found.push(s);
    }
    sheets = found.filter((s) => s.relevant && s.what_happened.length >= 40);
  } else {
    const s = await extractFacts(env, events);
    if (!s) return { ok: false, reason: 'fact extraction failed' };
    sheets = [s];
  }
  if (!sheets.length) return { ok: false, reason: 'no usable facts extracted' };

  const reason = notWorthPublishing(type, sheets);
  if (reason) return { ok: false, reason };

  // Step 2: write only from the facts, only the sections the facts support.
  const plan = sectionPlan(type, sheets);
  const written = await runJson<{ title?: unknown; summary?: unknown; sections?: unknown; tags?: unknown }>(env, WRITER_RULES, buildWriterPrompt(type, plan, sheets), 1800, 0.3);
  if (!written || typeof written.title !== 'string' || typeof written.summary !== 'string' || !buildHtml(written.sections)) {
    return { ok: false, reason: 'writer returned malformed JSON' };
  }
  const scores = sheets.map((s) => s.cvss ?? 0);
  return {
    ok: true,
    plan,
    grounding: sourceText(events.slice(0, 3)),
    post: {
      title: scrubDashes(written.title).trim(),
      summary: scrubDashes(written.summary).trim(),
      content: buildHtml(written.sections),
      tags: cleanTags(written.tags),
      confidence_score: Math.max(0, ...scores),
    },
  };
}
