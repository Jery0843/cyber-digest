import type { Env, CyberEvent } from './types';
import { fetchNVD } from './fetchers/nvd';
import { fetchCISA } from './fetchers/cisa';
import { fetchGitHubAdvisories } from './fetchers/github';
import { fetchRSSFeeds } from './fetchers/rss';
import { normalizeEvents } from './pipeline/normalize';
import { deduplicateEvents } from './pipeline/deduplicate';
import { rankEvents } from './pipeline/rank';
import { generateContent } from './generation/generator';
import { validateContent } from './generation/validator';
import type { PostKind } from './generation/plan';
import { savePost, logGeneration, getRecentSourceUrls, getRecentPosts } from './db/queries';

// ═══════════════════════════════════════════════════════════════════════════
// Cron Slot Detection
// The worker has two cron triggers:
//   "0 2 * * *"  → Morning run  (02:00 UTC / 07:30 IST)
//   "0 14 * * *" → Evening run  (14:00 UTC / 19:30 IST)
//
// Each run publishes up to three posts (news, explainer, analysis), but only
// when the sources support them. A thin day publishes fewer posts or none.
// The evening run re-fetches to catch newly published articles and
// skips only sources that were already used in a post TODAY.
// ═══════════════════════════════════════════════════════════════════════════

type CronSlot = 'morning' | 'evening' | 'manual';

function detectCronSlot(event: ScheduledEvent | { cron: string }): CronSlot {
  const cron = event.cron;
  if (cron === '0 2 * * *') return 'morning';
  if (cron === '0 14 * * *') return 'evening';
  return 'manual'; // Manual trigger via /__scheduled
}


// Chooses the events one post is written from.
//  news / blog: the best remaining event plus anything about the same CVE (blog prefers a CVE-bearing event).
//  article:     two or three events about the same vendor, so there is a real pattern to analyse.
function pickGroup(events: CyberEvent[], type: PostKind): CyberEvent[] | null {
  if (type === 'article') {
    const byVendor = new Map<string, CyberEvent[]>();
    for (const e of events.slice(0, 25)) {
      const key = e.vendor?.trim().toLowerCase();
      if (!key) continue;
      byVendor.set(key, [...(byVendor.get(key) ?? []), e]);
    }
    const best = [...byVendor.values()].filter((g) => g.length >= 2).sort((a, b) => b.length - a.length)[0];
    if (best) return best.slice(0, 3);
    // No shared vendor: fall back to a shared bug class or threat type.
    const themes = ['sql injection', 'cross-site scripting', 'file upload', 'path traversal', 'buffer overflow', 'deserialization', 'authentication bypass', 'privilege escalation', 'remote code execution', 'denial of service', 'ransomware', 'phishing', 'supply chain', 'wordpress'];
    const pool = events.slice(0, 25);
    const byTheme = themes.map((t) => pool.filter((e) => `${e.title} ${e.description}`.toLowerCase().includes(t)));
    const themed = byTheme.filter((g) => g.length >= 2).sort((a, b) => b.length - a.length)[0];
    return themed ? themed.slice(0, 3) : null;
  }
  const lead = (type === 'blog' ? events.slice(0, 10).find((e) => e.cve_id) : undefined) ?? events[0];
  const related = lead.cve_id ? events.filter((e) => e.id !== lead.id && e.cve_id === lead.cve_id) : [];
  return [lead, ...related].slice(0, 3);
}

export default {
  // Provide a fetch handler for testing the worker manually without waiting for cron
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/__scheduled') {
      await this.scheduled({ cron: 'manual', type: 'manual', scheduledTime: Date.now() } as unknown as ScheduledEvent, env, ctx);
      return new Response('Scheduled task executed manually.', { status: 200 });
    }
    return new Response('CyberDigest Worker is running. Dual cron scheduled (02:00 & 14:00 UTC).', { status: 200 });
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    const slot = detectCronSlot(event);
    console.log(`══════════════════════════════════════════════════════════════`);
    console.log(`Cron triggered: slot=${slot} | time=${new Date(event.scheduledTime).toISOString()}`);
    console.log(`══════════════════════════════════════════════════════════════`);

    let postsCreated = 0;
    
    try {
      // ─── 1. Fetch from all sources in parallel ─────────────────────────
      console.log('Fetching from data sources...');
      const [nvdEvents, cisaEvents, ghEvents, rssEvents] = await Promise.all([
        fetchNVD(),
        fetchCISA(),
        fetchGitHubAdvisories(),
        fetchRSSFeeds()
      ]);

      console.log(`[Sources] NVD: ${nvdEvents.length} | CISA: ${cisaEvents.length} | GitHub: ${ghEvents.length} | RSS: ${rssEvents.length}`);

      let allEvents = [...nvdEvents, ...cisaEvents, ...ghEvents, ...rssEvents];
      console.log(`[Pipeline] Total raw events from all sources: ${allEvents.length}`);

      // ─── 2. Filter out previously published sources ─────────────────────
      // Use a shorter lookback window so the evening run isn't starved
      // by the morning run consuming all sources.
      const recentUrls = await getRecentSourceUrls(env);
      const beforeDedup = allEvents.length;
      allEvents = allEvents.filter(e => !e.source_url || !recentUrls.has(e.source_url));
      console.log(`[DB Dedup] Removed ${beforeDedup - allEvents.length} already-published sources → ${allEvents.length} remain`);

      if (allEvents.length === 0) {
        console.log('No events collected. Skipping generation.');
        await logGeneration(env, 'skipped', 0, `No events found (slot: ${slot})`);
        return;
      }

      // ─── 3. Normalization & Deduplication ───────────────────────────────
      allEvents = await normalizeEvents(allEvents);
      allEvents = deduplicateEvents(allEvents);
      console.log(`[Pipeline] After normalize + dedup: ${allEvents.length} events`);

      // ─── 4. Freshness Gate ──────────────────────────────────────────────
      // Prefer same-day (24h), fallback to 48h
      const now = new Date();
      const oneDayAgo = new Date(now.getTime() - (24 * 60 * 60 * 1000));
      const twoDaysAgo = new Date(now.getTime() - (48 * 60 * 60 * 1000));

      const freshEvents = allEvents.filter(e => {
        const d = new Date(e.event_date);
        return !isNaN(d.getTime()) && d >= oneDayAgo;
      });

      if (freshEvents.length > 0) {
        allEvents = freshEvents;
        console.log(`[Freshness] ${freshEvents.length} events from last 24h — using these.`);
      } else {
        const fallbackEvents = allEvents.filter(e => {
          const d = new Date(e.event_date);
          return !isNaN(d.getTime()) && d >= twoDaysAgo;
        });
        allEvents = fallbackEvents;
        console.warn(`[Freshness] 0 events in last 24h. Falling back to ${fallbackEvents.length} events from last 48h.`);
      }

      if (allEvents.length === 0) {
        console.log('No fresh events remaining after freshness gate. Skipping generation.');
        await logGeneration(env, 'skipped', 0, `No fresh events within 24-48h window (slot: ${slot})`);
        return;
      }

      // ─── 5. Rank events ────────────────────────────────────────────────
      const rankedEvents = rankEvents(allEvents);
      console.log(`[Ranking] Top event: "${rankedEvents[0]?.title}" (score: ${(rankedEvents[0] as any)?.rankScore})`);

      // ─── 6. Generate posts ─────────────────────────────────────────────
      // Quality over quota: a day with thin sources publishes fewer posts, or none.
      const recent = await getRecentPosts(env, 7);
      let remainingEvents = [...rankedEvents];
      const notes: string[] = [];
      const MAX_TRIES = 4;

      for (const type of ['news', 'blog', 'article'] as PostKind[]) {
        let tries = 0;
        while (tries < MAX_TRIES && remainingEvents.length > 0) {
          const group = pickGroup(remainingEvents, type);
          if (!group) { notes.push(`${type}: no suitable group`); break; }
          tries++;
          remainingEvents = remainingEvents.filter((e) => !group.some((g) => g.id === e.id));

          console.log(`[Gen] ${type} try ${tries}: ${group.length} event(s), lead "${group[0].title}"`);
          const outcome = await generateContent(env, group, type);
          if (!outcome.ok) { notes.push(`${type}: ${outcome.reason}`); console.warn(`[Gen] skip: ${outcome.reason}`); continue; }

          const verdict = validateContent(outcome.post, { plan: outcome.plan, grounding: outcome.grounding, recent });
          if (!verdict.isValid) { notes.push(`${type}: ${verdict.reason}`); console.warn(`[Gen] rejected: ${verdict.reason}`); continue; }

          if (await savePost(env, { ...outcome.post, type }, group)) {
            postsCreated++;
            recent.push({ title: outcome.post.title, content: outcome.post.content });
            console.log(`[Gen] published ${type}: "${outcome.post.title}"`);
            break;
          }
          notes.push(`${type}: database save failed`);
        }
      }

      // ─── 7. Final log ──────────────────────────────────────────────────
      const status = postsCreated > 0 ? 'success' : 'skipped';
      await logGeneration(env, status, postsCreated, notes.length ? notes.join('; ').slice(0, 900) : null);
      console.log(`Run complete: slot=${slot} | posts=${postsCreated} | status=${status}`);
      for (const n of notes) console.log(`  note: ${n}`);

    } catch (err: any) {
      console.error('Fatal error during scheduled execution:', err);
      await logGeneration(env, 'failure', postsCreated, err.message || 'Unknown error');
    }
  }
};
