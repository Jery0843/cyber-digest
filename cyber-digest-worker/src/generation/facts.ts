import type { CyberEvent, Env } from '../types';
import { runJson } from './ai';

export type EventKind = 'vulnerability' | 'campaign' | 'breach' | 'policy' | 'research' | 'other';

// Everything the writer is allowed to say. Anything the sources do not state stays null or empty.
export interface FactSheet {
  relevant: boolean;
  kind: EventKind;
  subject: string;
  vendor: string | null;
  cve_ids: string[];
  cvss: number | null;
  exploited_in_wild: boolean;
  what_happened: string;
  affected: string | null;
  fixed_in: string | null;
  attack_vector: string | null;
  impact: string | null;
  mitigations: string[];
  indicators: string[];
}

export const EXTRACT_PROMPT = `You extract facts from cybersecurity source material. You do not write articles.

Copy only what the sources state. If a field is not stated, use null (or [] for lists). Never infer, never add general knowledge, never invent versions, endpoints, products or numbers.

Return JSON with exactly these keys:
{
  "relevant": true only if the sources describe a security vulnerability, attack, breach, malware, threat actor, or security policy/regulation. false for anything else,
  "kind": "vulnerability" | "campaign" | "breach" | "policy" | "research" | "other",
  "subject": "short noun phrase naming the product, actor or topic",
  "vendor": "vendor name or null",
  "cve_ids": ["CVE ids that appear in the sources"],
  "exploited_in_wild": true only if the sources say it is being exploited or attacked now,
  "what_happened": "1 to 3 plain sentences taken from the sources",
  "affected": "affected products and versions exactly as stated, or null",
  "fixed_in": "fixed version or patch exactly as stated, or null",
  "attack_vector": "how the flaw is reached or the attack is carried out, only if stated, or null",
  "impact": "what an attacker gains, only if stated, or null",
  "mitigations": ["concrete actions the sources recommend"],
  "indicators": ["IPs, domains, hashes or file names that the sources list"]
}`;

export function sourceText(events: CyberEvent[]): string {
  return events
    .map((e) => `${e.title}\n${e.cve_id ?? ''} ${e.severity ?? ''}\n${e.description}\n${(e.raw_json ?? '').slice(0, 4000)}`)
    .join('\n\n');
}

export function buildExtractionInput(events: CyberEvent[]): string {
  return events
    .map((e, i) => `--- SOURCE ${i + 1} (${e.source_name}) ---\nTitle: ${e.title}\n${e.cve_id ? `CVE: ${e.cve_id}\n` : ''}${e.severity ? `CVSS: ${e.severity}\n` : ''}Date: ${e.event_date}\nDescription: ${e.description}\nDetails: ${(e.raw_json ?? '').slice(0, 3000)}`)
    .join('\n\n');
}

const VERSION_TOKEN = /\b\d+(?:\.\d+){1,3}\b/g;

// A string survives only if every version number inside it also appears in the sources.
function grounded(value: unknown, haystack: string): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || /^(null|n\/a|none|unknown|not (stated|specified|available))\b/i.test(text)) return null;
  for (const token of text.match(VERSION_TOKEN) ?? []) if (!haystack.includes(token)) return null;
  return text;
}

function groundedList(value: unknown, haystack: string, max = 8): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => grounded(v, haystack)).filter((v): v is string => !!v).slice(0, max);
}

const KINDS: EventKind[] = ['vulnerability', 'campaign', 'breach', 'policy', 'research', 'other'];

// Turns the model's raw extraction into a sheet that only contains source-backed facts.
// Severity and exploitation come from the structured feeds first; the model never scores anything.
export function sanitizeFacts(raw: Partial<Record<keyof FactSheet, unknown>> | null, events: CyberEvent[]): FactSheet | null {
  if (!raw || typeof raw !== 'object') return null;
  const haystack = sourceText(events);
  const lower = haystack.toLowerCase();
  const cves = Array.isArray(raw.cve_ids) ? (raw.cve_ids as unknown[]).map((c) => String(c).toUpperCase()).filter((c) => /^CVE-\d{4}-\d{4,7}$/.test(c) && haystack.toUpperCase().includes(c)) : [];
  for (const e of events) if (e.cve_id && !cves.includes(e.cve_id.toUpperCase())) cves.push(e.cve_id.toUpperCase());
  const feedScores = events.map((e) => Number(e.severity ?? 0)).filter((n) => n > 0);
  const exploitedText = /actively exploited|exploited in the wild|known exploited|under active (?:exploitation|attack)|being exploited/.test(lower);
  const whatHappened = typeof raw.what_happened === 'string' ? raw.what_happened.trim() : '';
  return {
    relevant: raw.relevant === true,
    kind: KINDS.includes(raw.kind as EventKind) ? (raw.kind as EventKind) : 'other',
    subject: typeof raw.subject === 'string' && raw.subject.trim() ? raw.subject.trim() : events[0].title,
    vendor: typeof raw.vendor === 'string' && raw.vendor.trim() && lower.includes(raw.vendor.trim().toLowerCase()) ? raw.vendor.trim() : events[0].vendor,
    cve_ids: [...new Set(cves)],
    cvss: feedScores.length ? Math.max(...feedScores) : null,
    exploited_in_wild: events.some((e) => e.is_exploited) || (raw.exploited_in_wild === true && exploitedText),
    what_happened: whatHappened,
    affected: grounded(raw.affected, haystack),
    fixed_in: grounded(raw.fixed_in, haystack),
    attack_vector: grounded(raw.attack_vector, haystack),
    impact: grounded(raw.impact, haystack),
    mitigations: groundedList(raw.mitigations, haystack),
    indicators: groundedList(raw.indicators, haystack, 12),
  };
}

// How much concrete material there is to write from. Used to decide whether a post is worth publishing.
export function richness(f: FactSheet): number {
  return [f.affected, f.fixed_in, f.attack_vector, f.impact].filter(Boolean).length
    + (f.mitigations.length ? 1 : 0) + (f.indicators.length ? 1 : 0) + (f.cve_ids.length ? 1 : 0) + (f.cvss !== null ? 1 : 0);
}

export async function extractFacts(env: Env, events: CyberEvent[]): Promise<FactSheet | null> {
  const raw = await runJson<Partial<Record<keyof FactSheet, unknown>>>(env, EXTRACT_PROMPT, buildExtractionInput(events), 1200, 0);
  return sanitizeFacts(raw, events);
}
