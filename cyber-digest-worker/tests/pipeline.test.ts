import test from 'node:test';
import assert from 'node:assert/strict';
import type { CyberEvent } from '../src/types';
import { sanitizeFacts, richness, type FactSheet } from '../src/generation/facts';
import { sectionPlan } from '../src/generation/plan';
import { buildHtml, cleanTags, notWorthPublishing, sanitizeContent, scrubDashes, type GeneratedPost } from '../src/generation/generator';
import { validateContent } from '../src/generation/validator';

const event = (over: Partial<CyberEvent> = {}): CyberEvent => ({
  id: 'e1', title: 'Fortinet FortiOS buffer overflow exploited', description: 'A stack-based buffer overflow in FortiOS 7.0.0 through 7.0.16 lets remote attackers run code via crafted HTTP requests. Fixed in 7.0.17.',
  cve_id: 'CVE-2025-32756', severity: 9.8, vendor: 'Fortinet', source_url: 'https://example.com/a', source_name: 'CISA KEV', event_date: new Date().toISOString(), is_exploited: true, raw_json: '{}', ...over,
});

const rawFacts = {
  relevant: true, kind: 'vulnerability', subject: 'FortiOS', vendor: 'Fortinet', cve_ids: ['CVE-2025-32756', 'CVE-2099-0001'], exploited_in_wild: true,
  what_happened: 'A stack-based buffer overflow in FortiOS lets remote attackers run code via crafted HTTP requests.',
  affected: 'FortiOS 7.0.0 through 7.0.16', fixed_in: '7.0.19', attack_vector: 'crafted HTTP requests', impact: 'remote code execution', mitigations: ['Upgrade to 7.0.17', 'Disable the admin interface'], indicators: [],
};

test('facts: invented versions and CVEs are dropped, severity comes from the feed', () => {
  const f = sanitizeFacts({ ...rawFacts, cvss: 3.1 } as never, [event()])!;
  assert.equal(f.fixed_in, null, 'version 7.0.19 is not in the sources');
  assert.deepEqual(f.cve_ids, ['CVE-2025-32756']);
  assert.equal(f.cvss, 9.8);
  assert.equal(f.affected, 'FortiOS 7.0.0 through 7.0.16');
  assert.deepEqual(f.mitigations, ['Upgrade to 7.0.17', 'Disable the admin interface']);
});

test('facts: unrated events get cvss null, never a model guess', () => {
  const f = sanitizeFacts({ ...rawFacts, cvss: 8 } as never, [event({ severity: null, cve_id: null })])!;
  assert.equal(f.cvss, null);
});

test('plan: sections appear only when the facts exist', () => {
  const thin = sanitizeFacts({ relevant: true, kind: 'other', what_happened: 'A company said it had an incident affecting systems.' } as never, [event({ severity: null, cve_id: null })])!;
  assert.deepEqual(sectionPlan('news', [thin]).map((s) => s.heading), ['What happened']);
  const rich = sanitizeFacts(rawFacts as never, [event()])!;
  assert.deepEqual(sectionPlan('news', [rich]).map((s) => s.heading), ['What happened', 'Who is affected', 'How it works', 'What to do']);
});

test('gate: thin or irrelevant sources are not published', () => {
  const thin = sanitizeFacts({ relevant: true, kind: 'other', what_happened: 'A company said on Tuesday that it had detected an incident affecting some internal systems.' } as never, [event({ severity: null, cve_id: null, is_exploited: false })])!;
  assert.match(notWorthPublishing('news', [thin]) ?? '', /concrete fact/);
  const offTopic = { ...thin, relevant: false } as FactSheet;
  assert.match(notWorthPublishing('news', [offTopic]) ?? '', /not about a security event/);
  const rich = sanitizeFacts(rawFacts as never, [event()])!;
  assert.equal(notWorthPublishing('news', [rich]), null);
  assert.equal(notWorthPublishing('blog', [rich]), null);
  assert.match(notWorthPublishing('article', [rich]) ?? '', /fewer than two/);
  assert.ok(richness(rich) >= 5);
});

test('style: em dashes are removed, version ranges are kept', () => {
  assert.equal(scrubDashes('Patch now — attackers are active'), 'Patch now, attackers are active');
  assert.equal(scrubDashes('FortiOS 7.0.0–7.0.16'), 'FortiOS 7.0.0–7.0.16');
  assert.deepEqual(cleanTags(['Cybersecurity', 'FortiOS', 'fortios', '#Fortinet', 'Security']), ['FortiOS', 'Fortinet']);
});

const grounding = `${event().title} CVE-2025-32756 9.8 ${event().description}`;
const plan = sectionPlan('news', [sanitizeFacts(rawFacts as never, [event()])!]);
const good: GeneratedPost = {
  title: 'FortiOS buffer overflow is being exploited',
  summary: 'CISA lists the flaw as exploited.',
  tags: ['FortiOS', 'Fortinet', 'CVE-2025-32756'],
  confidence_score: 9.8,
  content: '<h2>What happened</h2><p>A stack-based buffer overflow in FortiOS lets remote attackers run code through crafted HTTP requests. CISA lists <code>CVE-2025-32756</code> as exploited, and the flaw carries a CVSS score of 9.8, which puts it in the critical range for any organisation that exposes the device to the internet.</p><h2>Who is affected</h2><p>FortiOS 7.0.0 through 7.0.16 are affected according to the advisory text that was published alongside the listing.</p><h2>What to do</h2><ul><li>Upgrade to 7.0.17.</li></ul>',
};

test('validator: accepts a grounded, planned post', () => {
  assert.deepEqual(validateContent(good, { plan, grounding, recent: [] }), { isValid: true });
});

test('validator: rejects unplanned sections, invented versions and generic advice', () => {
  const extra = { ...good, content: good.content + '<h2>Threat Hunting Queries</h2><p>text</p>' };
  assert.match(validateContent(extra, { plan, grounding, recent: [] }).reason ?? '', /unplanned section/);
  const version = { ...good, content: good.content.replace('7.0.17', '7.0.21') };
  assert.match(validateContent(version, { plan, grounding, recent: [] }).reason ?? '', /not in sources: 7\.0\.21/);
  const generic = { ...good, content: good.content.replace('<li>Upgrade to 7.0.17.</li>', '<li>Apply the latest patches.</li><li>Use network segmentation and defense-in-depth.</li>') };
  assert.match(validateContent(generic, { plan, grounding, recent: [] }).reason ?? '', /generic security advice/);
  const path = { ...good, content: good.content.replace('crafted HTTP requests', 'crafted requests to /api/v2/upload') };
  assert.match(validateContent(path, { plan, grounding, recent: [] }).reason ?? '', /path not in sources/);
});

test('validator: rejects a rehash of a recent post and filler', () => {
  const again = validateContent({ ...good, title: 'Another title entirely' }, { plan, grounding, recent: [{ title: 'Earlier', content: good.content }] });
  assert.match(again.reason ?? '', /repeats/);
  const filler = { ...good, content: good.content.replace('A stack-based', "In today's digital landscape, a stack-based") };
  assert.match(validateContent(filler, { plan, grounding, recent: [] }).reason ?? '', /filler/);
});

test('sanitizer: only allowlisted tags survive, with no attributes', () => {
  const dirty = '<h2 onclick="x()">Title</h2><p style="a:b">Hi <script>alert(1)</script><img src=x onerror=alert(1)><a href="javascript:alert(1)">l</a> <code>CVE-1</code></p><svg onload=alert(1)></svg>';
  const clean = sanitizeContent(dirty);
  assert.equal(clean, '<h2>Title</h2><p>Hi l <code>CVE-1</code></p>');
  assert.ok(!/on\w+=|javascript:|<script|<img|<svg/i.test(clean));
  assert.equal(sanitizeContent('a < b and c > d'), 'a &lt; b and c &gt; d');
});

test('builder: structured sections become escaped HTML, empty strings are dropped', () => {
  const html = buildHtml([{ heading: 'What happened', paragraphs: ['A <b>flaw</b> \u2014 serious', '', '  '], bullets: [] }, { heading: 'What to do', paragraphs: [], bullets: ['Upgrade to 7.0.17', ''] }]);
  assert.equal(html, '<h2>What happened</h2><p>A &lt;b&gt;flaw&lt;/b&gt;, serious</p><h2>What to do</h2><ul><li>Upgrade to 7.0.17</li></ul>');
});
