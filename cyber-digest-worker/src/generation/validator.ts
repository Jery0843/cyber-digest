import type { GeneratedPost } from './generator';
import type { Section } from './plan';

export interface ValidationResult {
  isValid: boolean;
  reason?: string;
}

export interface RecentPost {
  title: string;
  content: string;
}

export interface ValidationContext {
  plan: Section[];
  /** Raw source text the post was written from. Anything specific in the post must appear here. */
  grounding: string;
  /** Posts from this run and the last few days, used to catch repetition. */
  recent: RecentPost[];
}

const BOILERPLATE = [
  /apply (?:the )?(?:latest )?patches/i,
  /network segmentation/i,
  /defen[cs]e[- ]in[- ]depth/i,
  /monitor (?:your )?(?:logs|network traffic)/i,
  /principle of least privilege/i,
  /regular(?:ly)? (?:security )?(?:audits|updates|assessments)/i,
  /security awareness training/i,
  /stay (?:vigilant|informed)/i,
];

const FILLER = [
  /in today'?s (?:digital|fast-paced|ever-evolving|interconnected)/i,
  /(?:it is|it's) (?:crucial|important|essential|worth noting) (?:to|that)/i,
  /ever-evolving (?:threat )?landscape/i,
  /\bdelve\b/i,
];

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9.\s-]/g, ' ').split(/\s+/).filter(Boolean);

function shingles(s: string, n = 4): Set<string> {
  const w = words(s);
  const out = new Set<string>();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' '));
  return out;
}

export function similarity(a: string, b: string): number {
  const x = shingles(a), y = shingles(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const s of x) if (y.has(s)) shared++;
  return shared / Math.min(x.size, y.size);
}

function titleOverlap(a: string, b: string): number {
  const x = new Set(words(a).filter((w) => w.length > 3)), y = new Set(words(b).filter((w) => w.length > 3));
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / Math.min(x.size, y.size);
}

export function validateContent(post: GeneratedPost, ctx: ValidationContext): ValidationResult {
  const body = text(post.content);
  const count = words(body).length;
  if (count < 60) return { isValid: false, reason: `too short (${count} words)` };
  if (count > 700) return { isValid: false, reason: `too long (${count} words)` };
  if (!post.title || post.title.length > 110) return { isValid: false, reason: 'title missing or too long' };
  if (!post.tags.length) return { isValid: false, reason: 'no specific tags' };

  // 1. Only the planned sections, in order, with no extras.
  const headings = [...post.content.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)].map((m) => text(m[1]).toLowerCase());
  const allowed = ctx.plan.map((s) => s.heading.toLowerCase());
  const extra = headings.find((h) => !allowed.includes(h));
  if (extra) return { isValid: false, reason: `unplanned section "${extra}"` };
  if (headings[0] !== allowed[0]) return { isValid: false, reason: `first section must be "${ctx.plan[0].heading}"` };

  // 2. Specifics must come from the sources: versions, CVE ids, URL-like paths.
  const haystack = ctx.grounding.toLowerCase();
  for (const token of body.match(/\b\d+(?:\.\d+){1,3}\b/g) ?? []) {
    if (!haystack.includes(token.toLowerCase())) return { isValid: false, reason: `version-like number not in sources: ${token}` };
  }
  for (const cve of body.match(/CVE-\d{4}-\d{4,7}/gi) ?? []) {
    if (!haystack.includes(cve.toLowerCase())) return { isValid: false, reason: `CVE not in sources: ${cve}` };
  }
  for (const path of body.match(/(?<![\w.])\/[a-z0-9_\-]+(?:\/[a-z0-9_\-.]+)+/gi) ?? []) {
    if (!haystack.includes(path.toLowerCase())) return { isValid: false, reason: `path not in sources: ${path}` };
  }

  // 3. No generic advice or filler.
  const boiler = BOILERPLATE.filter((re) => re.test(body) && !re.test(ctx.grounding));
  if (boiler.length >= 2) return { isValid: false, reason: 'generic security advice not found in sources' };
  const filler = FILLER.find((re) => re.test(body));
  if (filler) return { isValid: false, reason: `filler phrase: ${filler.source}` };

  // 4. Not a rehash of something already published.
  for (const prev of ctx.recent) {
    if (titleOverlap(post.title, prev.title) > 0.75) return { isValid: false, reason: `title repeats "${prev.title}"` };
    if (similarity(body, text(prev.content)) > 0.3) return { isValid: false, reason: `text repeats "${prev.title}"` };
  }
  return { isValid: true };
}
