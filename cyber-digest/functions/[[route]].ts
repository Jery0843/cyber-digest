import { type Context, Hono } from 'hono';
import { handle } from 'hono/cloudflare-pages';
import {
  getAllTags,
  getArchiveDates,
  getLatestPosts,
  getPostBySlug,
  getPostCount,
  getPostCountByType,
  getPostsByDate,
  getPostsByTag,
  getPostsByType,
  getTodaysPosts,
} from '../src/lib/db';
import type { Env as AppEnv, Post, PostSource, PostType, PostWithTags } from '../src/lib/types';

type Bindings = AppEnv;
type HonoEnv = { Bindings: Bindings };

const app = new Hono<HonoEnv>();
const siteUrl = 'https://digest.jerome.co.in';

// ── Security headers ─────────────────────────────────────────────────────────
// The only inline script is the one-line `js` class toggle below; its hash is pinned here.
// Google analytics hosts are allowed because Cloudflare Zaraz loads GA on this site.
const JS_FLAG = "document.documentElement.classList.add('js')";
const JS_FLAG_HASH = 'sha256-Du+OJKJSbdUgz5nrHeWWINvez6XKDDU/tyj/5c2uvwo=';
// Changes on every deploy so browsers never keep a stale stylesheet or script.
let assetVersion = 'dev';
app.use('*', async (c, next) => {
  const sha = (c.env as unknown as Record<string, string | undefined>).CF_PAGES_COMMIT_SHA;
  if (sha) assetVersion = sha.slice(0, 8);
  await next();
  c.header('Content-Security-Policy', `default-src 'self'; script-src 'self' '${JS_FLAG_HASH}'; style-src 'self'; img-src 'self' data: https://*.google-analytics.com https://*.g.doubleclick.net https://www.google.com; font-src 'self'; connect-src 'self' https://*.google-analytics.com https://*.analytics.google.com https://*.g.doubleclick.net https://www.google.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`);
  c.header('Cache-Control', 'no-cache');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
});

// ── Helpers ──────────────────────────────────────────────────────────────────
function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeAttr(value: unknown): string {
  return escapeHtml(value);
}

function formatDate(value?: string, long = false): string {
  if (!value) return 'N/A';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('en-US', long
    ? { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatDay(value?: string): string {
  const date = new Date(value ?? '');
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', { day: '2-digit', month: 'short' });
}

function jsonLdScript(data: unknown): string {
  return `<script type="application/ld+json">${JSON.stringify(data).replaceAll('<', '\\u003c')}</script>`;
}

const TYPE_LABEL: Record<PostType, string> = { news: 'News', blog: 'Explainer', article: 'Analysis' };

const scoreOf = (post: Post): number => {
  const n = Number(post.confidence_score ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

function severityLabel(score: number): string {
  if (score >= 9) return 'Critical';
  if (score >= 7) return 'High';
  if (score >= 4) return 'Medium';
  return 'Low';
}

function readMinutes(html: string): number {
  const words = html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 220));
}

function findCve(post: Post): string | null {
  const m = `${post.title} ${post.summary} ${post.content}`.match(/CVE-\d{4}-\d{4,7}/i);
  return m ? m[0].toUpperCase() : null;
}

function reportsExploitation(post: Post): boolean {
  return /actively exploited|exploited in the wild|known exploited|under active (exploitation|attack)/i.test(`${post.title} ${post.summary}`);
}

// Post bodies are model-written HTML. Rebuild them from an allowlist: only these tags survive,
// all attributes are dropped (links keep an http(s) href), everything else becomes plain text.
const SAFE_TAGS = new Set(['h2', 'h3', 'h4', 'p', 'ul', 'ol', 'li', 'code', 'pre', 'strong', 'em', 'b', 'i', 'br', 'blockquote', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td']);

function safeHtml(html: string): string {
  const src = String(html ?? '').replace(/<\s*(script|style|iframe|object|embed|svg|math|template|noscript)\b[\s\S]*?(?:<\s*\/\s*\1\s*>|$)/gi, '');
  const text = (value: string) => value.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g;
  let out = '';
  let last = 0;
  for (let m = tag.exec(src); m; m = tag.exec(src)) {
    out += text(src.slice(last, m.index));
    last = tag.lastIndex;
    const name = m[2].toLowerCase();
    if (!SAFE_TAGS.has(name)) continue;
    if (m[1]) { out += name === 'br' ? '' : `</${name}>`; continue; }
    if (name === 'a') {
      const href = /href\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[3]);
      const url = (href?.[1] ?? href?.[2] ?? '').trim();
      out += /^https?:\/\//i.test(url) ? `<a href="${escapeAttr(url)}" rel="noopener noreferrer nofollow" target="_blank">` : '<a>';
    } else {
      out += `<${name}>`;
    }
  }
  return out + text(src.slice(last));
}

// Model-written text can contain em dashes; the house style has none.
const nd = (value: unknown): string => String(value ?? '').replace(/\s*\u2014\s*/g, ', ');

async function safePosts<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    console.error(error);
    return fallback;
  }
}

// ── Shell ────────────────────────────────────────────────────────────────────
const NAV: [string, string][] = [['/', 'Today'], ['/news', 'News'], ['/articles', 'Analysis'], ['/blog', 'Explainers'], ['/archive', 'Archive']];

function navHtml(path: string): string {
  const current = (href: string) => (href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`)) ? ' aria-current="page"' : '';
  const items = NAV.map(([href, label]) => `<li><a href="${href}"${current(href)}>${label}</a></li>`).join('');
  return `<nav class="nav" aria-label="Primary"><button class="nav-toggle" type="button" aria-expanded="false" aria-controls="nav-list">Menu +</button><ul id="nav-list">${items}<li><a class="lab-link" href="/education"${current('/education')}>Hack Lab →</a></li></ul></nav>`;
}

function masthead(path: string, compact: boolean): string {
  const date = new Date().toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  if (compact) {
    return `<header class="masthead masthead--compact wrap"><div class="bar"><a class="wordmark" href="/" aria-label="CyberDigest home"><span>CyberDigest</span></a>${navHtml(path)}</div></header>`;
  }
  return `<header class="masthead wrap"><div class="dateline mono mute"><span>Daily cybersecurity digest</span><span>${escapeHtml(date)}</span><span>Filed from public sources</span></div><div class="rules"></div><a class="wordmark" href="/" aria-label="CyberDigest home"><span>CyberDigest</span></a>${navHtml(path)}</header>`;
}

function footer(): string {
  return `<footer class="foot wrap"><div class="foot__row"><span class="foot__brand">CyberDigest</span><nav aria-label="Footer"><a href="/rss.xml">RSS</a><a href="/archive">Archive</a><a href="/education">Hack Lab</a><a href="https://0xjerry.jerome.co.in" rel="noopener noreferrer">0xJerry's Lab</a></nav></div><p class="foot__note mono mute">Written by machine from public sources. Every claim links to its source.</p></footer>`;
}

function layout(options: { title?: string; description?: string; path?: string; ogType?: string; head?: string; compact?: boolean; body: string }): string {
  const title = options.title ?? 'CyberDigest | Daily Cybersecurity Digest';
  const description = options.description ?? 'A daily cybersecurity digest: what was disclosed, who is affected, and what to do, written from CISA, NVD, GitHub advisories and trusted feeds, with every claim linked to its source.';
  const path = options.path ?? '/';
  const canonical = `${siteUrl}${path}`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="description" content="${escapeAttr(description)}"><meta name="robots" content="index, follow, max-image-preview:large"><meta name="theme-color" content="#EDE8DC"><title>${escapeHtml(title)}</title><link rel="canonical" href="${escapeAttr(canonical)}"><meta property="og:title" content="${escapeAttr(title)}"><meta property="og:description" content="${escapeAttr(description)}"><meta property="og:type" content="${escapeAttr(options.ogType ?? 'website')}"><meta property="og:url" content="${escapeAttr(canonical)}"><meta property="og:site_name" content="CyberDigest"><meta property="og:locale" content="en_US"><meta name="twitter:card" content="summary"><meta name="twitter:title" content="${escapeAttr(title)}"><meta name="twitter:description" content="${escapeAttr(description)}"><link rel="alternate" type="application/rss+xml" title="CyberDigest RSS" href="/rss.xml"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><link rel="manifest" href="/manifest.json"><link rel="preload" href="/fonts/fraunces-700.woff2" as="font" type="font/woff2" crossorigin><link rel="preload" href="/fonts/newsreader-400.woff2" as="font" type="font/woff2" crossorigin><link rel="stylesheet" href="/styles/site.css?v=${assetVersion}"><script>${JS_FLAG}</script>${options.head ?? ''}</head><body><a class="skip" href="#main">Skip to content</a>${masthead(path, options.compact ?? path !== '/')}<main id="main">${options.body}</main>${footer()}<script src="/site.js?v=${assetVersion}" defer></script></body></html>`;
}

// ── Components ───────────────────────────────────────────────────────────────
function ledgerRow(post: Post): string {
  const s = scoreOf(post);
  const score = s
    ? `<span class="ledger__score${s >= 8 ? ' ledger__score--hi' : ''}">${s.toFixed(1)}</span>`
    : `<span class="ledger__score ledger__score--none" role="img" aria-label="No severity rating">NR</span>`;
  return `<li><a href="/post/${encodeURIComponent(post.slug)}"><span class="ledger__date mono mute">${escapeHtml(formatDay(post.published_at))}</span><span class="ledger__title">${escapeHtml(nd(post.title))}</span><span class="ledger__type mono mute">${TYPE_LABEL[post.type] ?? escapeHtml(post.type)}</span>${score}</a></li>`;
}

function ledger(posts: Post[], reveal = true): string {
  return `<ul class="ledger"${reveal ? ' data-reveal' : ''}>${posts.map(ledgerRow).join('')}</ul>`;
}

function story(post: Post): string {
  const s = scoreOf(post);
  return `<article class="story"><span class="kicker">${TYPE_LABEL[post.type]} · ${readMinutes(post.content)} min</span><h3><a href="/post/${encodeURIComponent(post.slug)}">${escapeHtml(nd(post.title))}</a></h3><p>${escapeHtml(nd(post.summary))}</p><span class="mono mute">${s ? `${severityLabel(s)} · ${s.toFixed(1)}` : 'No severity rating'}</span></article>`;
}

function facts(rows: [string, string | null | undefined][]): string {
  const shown = rows.filter(([, v]) => v);
  if (!shown.length) return '';
  return `<dl class="facts">${shown.map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`).join('')}</dl>`;
}

function postFacts(post: Post, sourceCount?: number): [string, string | null][] {
  return [
    ['CVE', findCve(post)],
    ['Reported exploited', reportsExploitation(post) ? 'Yes, see sources' : null],
    ['Filed', formatDate(post.published_at)],
    ['Sources', String(sourceCount ?? post.source_count ?? '') || null],
    ['Read time', `${readMinutes(post.content)} min`],
  ];
}

function sectionHead(title: string, link?: [string, string]): string {
  return `<div class="section-head" data-reveal="rule"><h2>${escapeHtml(title)}</h2>${link ? `<a href="${link[0]}">${escapeHtml(link[1])}</a>` : ''}</div>`;
}

function labModules(): string {
  const live = [['01', 'Introduction to Ethical Hacking', 'Foundations', '/education/module-1'], ['02', 'Footprinting and Reconnaissance', 'Recon', '/education/module-2']];
  return `<ol class="modules">${live.map(([n, t, m, href]) => `<li class="module"><a href="${href}"><span class="module__n">${n}</span><span><span class="mono mute">${m}</span><h3>${t}</h3></span><span class="arrow mono">Read →</span></a></li>`).join('')}</ol>`;
}

// ── Home ─────────────────────────────────────────────────────────────────────
app.get('/', async (c) => {
  const db = c.env.DB;
  const [todayPosts, recent] = await Promise.all([
    safePosts(() => getTodaysPosts(db), [] as Post[]),
    safePosts(() => getLatestPosts(db, 24), [] as Post[]),
  ]);
  const quiet = todayPosts.length === 0;
  const ranked = [...todayPosts].sort((a, b) => scoreOf(b) - scoreOf(a));
  const lead = quiet ? recent[0] : ranked[0];
  const also = quiet ? [] : ranked.slice(1, 3);
  const shown = new Set([lead?.id, ...also.map((p) => p.id)]);
  const rest = recent.filter((p) => !shown.has(p.id)).slice(0, 12);

  let leadHtml = '';
  if (lead) {
    const s = scoreOf(lead);
    const exploited = reportsExploitation(lead);
    const kicker = `${quiet ? 'Last filing' : 'Lead'} · ${TYPE_LABEL[lead.type]}${exploited ? ' · reported exploited' : ''}`;
    const side = `${s ? `<p class="mono mute">Severity</p><p class="numeral numeral--hero" data-count="${s.toFixed(1)}">${s.toFixed(1)}</p><p class="mono"><strong>${severityLabel(s)}</strong></p>` : '<p class="mono mute">Severity not rated</p>'}${facts(postFacts(lead))}`;
    leadHtml = `<section class="lead" aria-labelledby="lead-title"><div class="lead__copy"><span class="kicker">${escapeHtml(kicker)}</span><h2 class="lead__title" id="lead-title" data-reveal="mask"><a href="/post/${encodeURIComponent(lead.slug)}">${escapeHtml(nd(lead.title))}</a></h2><p class="lead__deck">${escapeHtml(nd(lead.summary))}</p><div class="lead__by"><span class="mono mute">${readMinutes(lead.content)} min read</span><a class="link-arrow" href="/post/${encodeURIComponent(lead.slug)}">Read the filing →</a></div></div><div class="lead__side">${side}</div></section>`;
  }

  const quietHtml = quiet
    ? `<section class="quiet"><h1>${lead ? 'A quiet day.' : 'Nothing filed yet.'}</h1><p>${lead ? 'Nothing met our bar today. We only publish what public sources support, so some days the paper is short. The most recent filing is below.' : 'The first edition appears after the next scheduled run.'}</p></section>`
    : '';

  const alsoHtml = also.length ? `<section class="section" aria-label="Also today">${sectionHead('Also today', ['/archive', `${also.length} more filed`])}<div class="stories">${also.map(story).join('')}</div></section>` : '';
  const ledgerHtml = rest.length ? `<section class="section" aria-label="The ledger">${sectionHead('The ledger', ['/archive', 'Full archive →'])}${ledger(rest)}</section>` : '';
  const labHtml = `<section class="section" aria-label="Hack Lab">${sectionHead('Hack Lab', ['/education', 'All modules →'])}${labModules()}</section>`;

  return c.html(layout({
    path: '/',
    body: `<div class="wrap">${quietHtml}${leadHtml}${alsoHtml}${ledgerHtml}${labHtml}</div>`,
  }));
});

// ── Listings ─────────────────────────────────────────────────────────────────
async function listingPage(c: Context<HonoEnv>, type: PostType, title: string, label: string, description: string) {
  const [posts, total] = await Promise.all([
    safePosts(() => getPostsByType(c.env.DB, type, 40), [] as Post[]),
    safePosts(() => getPostCountByType(c.env.DB, type), 0),
  ]);
  const path = `/${type === 'article' ? 'articles' : type}`;
  return c.html(layout({
    title: `${title} | CyberDigest`,
    description,
    path,
    body: `<div class="wrap"><header class="page-head"><span class="kicker">${escapeHtml(label)}</span><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p><span class="mono mute">${total} filing${total === 1 ? '' : 's'}</span></header>${posts.length ? `<div class="section">${ledger(posts)}</div>` : `<p class="empty">Nothing filed under ${escapeHtml(title.toLowerCase())} yet.</p>`}</div>`,
  }));
}

app.get('/news', (c) => listingPage(c, 'news', 'News', 'Daily updates', 'Short, sourced briefings on what was disclosed or exploited: what happened, who is affected, what to do.'));
app.get('/blog', (c) => listingPage(c, 'blog', 'Explainers', 'Educational posts', 'Practical explainers: how a class of bug works and why it keeps shipping.'));
app.get('/articles', (c) => listingPage(c, 'article', 'Analysis', 'Deep analysis', 'Long-form analysis of trends across disclosures, with guidance on what to prioritise.'));

// ── Hack Lab index ───────────────────────────────────────────────────────────
app.get('/education', (c) => {
  const jsonLd = jsonLdScript([
    {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      '@id': `${siteUrl}/education#collection`,
      name: 'Hack Lab',
      headline: 'Hack Lab - Ethical Hacking Education',
      description: 'Advanced offensive security resources, structured learning modules, and ethical hacking methodology.',
      url: `${siteUrl}/education`,
      publisher: { '@type': 'Organization', name: 'CyberDigest', url: siteUrl },
      mainEntity: {
        '@type': 'ItemList',
        name: 'Hack Lab Curriculum',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Introduction to Ethical Hacking', url: `${siteUrl}/education/module-1` },
          { '@type': 'ListItem', position: 2, name: 'Footprinting and Reconnaissance', url: `${siteUrl}/education/module-2` },
          { '@type': 'ListItem', position: 3, name: 'Scanning Networks', description: 'Coming soon' },
          { '@type': 'ListItem', position: 4, name: 'Enumeration', description: 'Coming soon' },
        ],
      },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'CyberDigest', item: siteUrl },
        { '@type': 'ListItem', position: 2, name: 'Hack Lab', item: `${siteUrl}/education` },
      ],
    },
  ]);
  const soon = [['03', 'Scanning Networks'], ['04', 'Enumeration']];
  const cycle = [['Reconnaissance', 'Information gathering using OSINT, DNS enumeration, and target surface mapping.'], ['Weaponization & delivery', 'Crafting payloads and selecting delivery vectors based on discovered vulnerabilities.'], ['Exploitation & escalation', 'Executing attacks to gain initial access, then climbing privileges vertically and horizontally.']];
  return c.html(layout({
    title: 'Hack Lab | Ethical Hacking Education',
    description: 'CyberDigest Hack Lab offers structured ethical hacking modules covering security fundamentals, reconnaissance, scanning, enumeration, and defensive methodology.',
    path: '/education',
    head: jsonLd,
    body: `<div class="wrap"><header class="page-head"><span class="kicker">Education &amp; training</span><h1>Hack Lab</h1><p>Learn how the attack works, so the advisories mean something. Structured modules on ethical hacking methodology.</p></header>
      <section class="section" aria-label="Curriculum">${sectionHead('Curriculum')}<ol class="modules">${[['01', 'Introduction to Ethical Hacking', 'Foundations', '/education/module-1'], ['02', 'Footprinting and Reconnaissance', 'Recon', '/education/module-2']].map(([n, t, m, href]) => `<li class="module"><a href="${href}"><span class="module__n">${n}</span><span><span class="mono mute">${m}</span><h3>${t}</h3></span><span class="arrow mono">Read →</span></a></li>`).join('')}${soon.map(([n, t]) => `<li class="module module--soon"><div class="module__row"><span class="module__n">${n}</span><span><span class="mono">Coming soon</span><h3>${t}</h3></span><span></span></div></li>`).join('')}</ol></section>
      <section class="section" aria-label="Attack lifecycle">${sectionHead('The attack lifecycle')}<ol class="cycle">${cycle.map(([t, d], i) => `<li><span class="mono signal">0${i + 1}</span><h3>${t}</h3><p>${d}</p></li>`).join('')}</ol></section></div>`,
  }));
});


app.get('/education/module-1', (c) => {
  const jsonLd = jsonLdScript([
    {
      '@context': 'https://schema.org',
      '@type': 'LearningResource',
      '@id': `${siteUrl}/education/module-1#learning-resource`,
      name: 'Introduction to Ethical Hacking',
      headline: 'Module 1: Introduction to Ethical Hacking',
      description: 'A comprehensive guide to information security, threat modeling, hacker classes, attack vectors, security controls, incident response, and ethical hacking laws.',
      url: `${siteUrl}/education/module-1`,
      isPartOf: { '@type': 'Course', name: 'Hack Lab Ethical Hacking Curriculum', url: `${siteUrl}/education` },
      learningResourceType: 'Course Module',
      educationalLevel: 'Beginner to Intermediate',
      teaches: [
        'Information security fundamentals',
        'Threat modeling',
        'Ethical hacking methodology',
        'Security controls',
        'Incident response',
        'Cybersecurity laws and standards',
      ],
      publisher: { '@type': 'Organization', name: 'CyberDigest', url: siteUrl },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'CyberDigest', item: siteUrl },
        { '@type': 'ListItem', position: 2, name: 'Hack Lab', item: `${siteUrl}/education` },
        { '@type': 'ListItem', position: 3, name: 'Introduction to Ethical Hacking', item: `${siteUrl}/education/module-1` },
      ],
    },
  ]);

  return c.html(layout({
    title: 'Module 1: Introduction to Ethical Hacking - CyberDigest Hack Lab',
    description: 'Learn ethical hacking fundamentals, information security concepts, threat modeling, attack vectors, security controls, incident response, and cyber law basics.',
    path: '/education/module-1',
    ogType: 'article',
    compact: true,
    head: jsonLd,
    body: `
      <div class="wrap"><div class="lab">
          <article class="post-page animate-in">
            <header class="post-page__header">
              <div class="post-page__meta"><span class="type-badge type-badge--article">Module 01</span></div>
              <h1 class="post-page__title">Introduction to Ethical Hacking</h1>
              <p class="post-page__summary">A comprehensive exploration of the fundamental concepts of information security, hacking methodologies, security controls, and the legal frameworks governing ethical hacking operations.</p>
            </header>

            <div class="post-content animate-in">
              
              <!-- Section 1 -->
              <div class="glass-card">
                <h2>1. Information Security Overview</h2>
                <p>Information security is the practice of protecting information by mitigating information risks. It is the state of well-being of information and infrastructure in which the possibility of theft, tampering, and disruption of information and services is kept low or tolerable.</p>
                
                <h3>The Core Elements (CIA Triad + 2)</h3>
                <p>Modern information security relies on five foundational pillars:</p>
                <div class="u-grid u-grid-2">
                  <div>
                    <strong>Confidentiality</strong>
                    Assurance that information is accessible only to authorized entities. Breaches occur due to improper data handling or unauthorized access. Controls include encryption, access controls, and data classification.
                  </div>
                  <div>
                    <strong>Integrity</strong>
                    The trustworthiness of data or resources. It guarantees that information has not been improperly altered. Controls include hashing algorithms (SHA-256), digital signatures, and strict access controls.
                  </div>
                  <div>
                    <strong>Availability</strong>
                    Assurance that systems delivering and storing information are accessible when required. Controls include redundancy (RAID), failover clusters, and DDoS mitigation strategies.
                  </div>
                  <div>
                    <strong class="u-red">Authenticity</strong>
                    The characteristic of a communication or document that ensures the quality of being genuine. Controls include Biometrics, Smart Cards, and PKI Certificates.
                  </div>
                  <div>
                    <strong>Non-Repudiation</strong>
                    A guarantee that the sender of a message cannot later deny having sent the message, and the recipient cannot deny having received it. Digital signatures and audit trails provide non-repudiation.
                  </div>
                </div>

                <h3>Information Security Terminology</h3>
                <div class="u-grid u-grid-2">
                  <div>
                    <strong>Hack Value:</strong> The notion among hackers that something is worth doing or is interesting. It is the perceived value of a target.
                  </div>
                  <div>
                    <strong>Vulnerability:</strong> The existence of a weakness, design, or implementation error that can lead to an unexpected event compromising the system.
                  </div>
                  <div>
                    <strong>Exploit:</strong> A breach of IT system security through vulnerabilities. It refers to the malicious code or technique used to take advantage of a flaw.
                  </div>
                  <div>
                    <strong>Payload:</strong> The part of malware or an exploit that performs the intended malicious action, such as deleting data or stealing passwords.
                  </div>
                  <div>
                    <strong>Zero-Day Attack:</strong> An attack that exploits a previously unknown computer vulnerability. "Zero-day" implies the developers had zero days of notice to fix the flaw before it was exploited.
                  </div>
                  <div>
                    <strong>Daisy Chaining:</strong> Gaining access to one network or computer and using it to gain access to multiple other networks.
                  </div>
                  <div>
                    <strong>Doxing:</strong> Publishing personally identifiable information about an individual or organization, usually gathered from public databases, social media, or hacking.
                  </div>
                  <div>
                    <strong>Target of Evaluation (TOE):</strong> An IT product or system and its associated administrator and user guidance documentation that is the subject of an evaluation.
                  </div>
                </div>
              </div>

              <!-- Section 2 -->
              <h2 class="u-red">2. Motives, Goals, and Attack Vectors</h2>
              <p>Understanding the "why" and "how" of an attack is critical to anticipating it. Every cyberattack can be mathematically conceptualized as:</p>
              
              <div class="u-mono">
                Attack = Motive (Goal) + Method (TTP) + Vulnerability
              </div>

              <div class="u-grid u-grid-2">
                <div>
                  <h3>Common Motives</h3>
                  <ul>
                    <li>Disrupting business continuity</li>
                    <li>Information theft and corporate espionage</li>
                    <li>Financial loss to the target (Ransomware)</li>
                    <li>State-sponsored military objectives</li>
                    <li>Propagating religious or political beliefs</li>
                    <li>Damaging target reputation or exacting revenge</li>
                  </ul>
                </div>
                <div>
                  <h3>Threat Categories</h3>
                  <ul>
                    <li><strong>Network Threats:</strong> Information gathering, sniffing, spoofing, session hijacking, MITM attacks.</li>
                    <li><strong>Host Threats:</strong> Malware, footprinting, password guessing, privilege escalation, DoS attacks.</li>
                    <li><strong>Application Threats:</strong> Injection attacks (SQLi), XSS, parameter tampering, directory traversal.</li>
                  </ul>
                </div>
              </div>

              <h3>Tactics, Techniques, and Procedures (TTPs)</h3>
              <p>Threat actors do not attack randomly; they follow established TTPs:</p>
              <table>
                <tr>
                  <th>Component</th>
                  <th>Definition</th>
                  <th>Example</th>
                </tr>
                <tr>
                  <td><strong>Tactics</strong></td>
                  <td>The overarching strategy adopted by an attacker.</td>
                  <td>Initial Access</td>
                </tr>
                <tr>
                  <td><strong>Techniques</strong></td>
                  <td>Technical methods used to achieve the tactic.</td>
                  <td>Phishing / Spearphishing</td>
                </tr>
                <tr>
                  <td><strong>Procedures</strong></td>
                  <td>The step-by-step approach to launch the attack.</td>
                  <td>Sending a macro-enabled Excel document via email.</td>
                </tr>
              </table>

              <h3>Top Information Security Attack Vectors</h3>
              <p>An attack vector is a path or means by which a hacker gains access to a computer or network server. The most prevalent vectors today include:</p>
              <div class="u-grid u-grid-2">
                <div>
                  <strong>Cloud Computing Threats</strong>
                  Flaws in cloud deployment, misconfigured buckets, insecure APIs, and lack of visibility.
                </div>
                <div>
                  <strong>Advanced Persistent Threats (APT)</strong>
                  Stealthy and continuous computer network attack processes orchestrated by highly skilled state-sponsored actors targeting specific entities.
                </div>
                <div>
                  <strong>Mobile Device Threats</strong>
                  Malicious apps, smishing, weak encryption, and insecure OS implementations on BYOD devices.
                </div>
                <div>
                  <strong>Insider Threats</strong>
                  Disgruntled employees or contractors misusing authorized access to steal or destroy data.
                </div>
                <div>
                  <strong>IoT Threats</strong>
                  Default passwords, lack of firmware updates, and botnet recruiting (e.g., Mirai) across interconnected smart devices.
                </div>
                <div>
                  <strong>Web Application Threats</strong>
                  Exploiting software flaws like Cross-Site Scripting (XSS), SQL injection, and insecure direct object references (IDOR).
                </div>
              </div>

              <!-- Section 3 -->
              <h2>3. Classification of Attacks &amp; Information Warfare</h2>
              
              <h3>Classification of Attacks</h3>
              <p>Attacks are broadly categorized based on their execution methodology and the location of the attacker relative to the target.</p>
              
              <div class="u-flex">
                <div>
                  <strong>Passive Attacks</strong>
                  <p>The attacker intercepts data without altering it. Because there is no active interaction, these attacks are exceedingly difficult to detect. <em>Examples: Network sniffing, traffic analysis, eavesdropping.</em></p>
                </div>
                <div>
                  <strong>Active Attacks</strong>
                  <p>The attacker actively tampers with data or disrupts communications. These attacks generate detectable noise on the network. <em>Examples: DoS, DDoS, SQL Injection, Man-in-the-Middle (MITM).</em></p>
                </div>
                <div>
                  <strong>Close-In Attacks</strong>
                  <p>The attacker must be in physical proximity to the target network or personnel. <em>Examples: Shoulder surfing, dumpster diving, unauthorized facility entry.</em></p>
                </div>
                <div>
                  <strong>Insider Attacks</strong>
                  <p>Executed by a trusted entity (employee, contractor) who misuses privileged access. <em>Examples: Data exfiltration, planting logic bombs, intentional misconfiguration.</em></p>
                </div>
                <div>
                  <strong>Distribution Attacks</strong>
                  <p>Also known as Supply Chain attacks. The attacker tampers with hardware or software at its source or during transit prior to installation. <em>Examples: Malicious firmware injection, compromised software updates.</em></p>
                </div>
              </div>

              <h3>Information Warfare (InfoWar)</h3>
              <p>Information warfare is the use of ICT to gain competitive advantages over an opponent. According to Martin Libicki, information warfare is divided into several categories:</p>
              <div class="u-grid u-grid-2">
                <div>
                  <strong>Command and Control (C2) Warfare:</strong> Disrupting the enemy's C2 systems while protecting one's own.
                </div>
                <div>
                  <strong>Intelligence-based Warfare:</strong> Designing, protecting, and denying systems that seek sufficient knowledge to dominate the battlespace.
                </div>
                <div>
                  <strong>Electronic Warfare:</strong> Using radio, electronic, or cryptographic techniques to degrade communication capabilities.
                </div>
                <div>
                  <strong>Psychological Warfare:</strong> Using information to change the minds of friends, neutrals, and foes (e.g., demagoguery).
                </div>
                <div>
                  <strong>Hacker Warfare:</strong> Attacking civilian and military computer systems using software flaws, logic bombs, and viruses.
                </div>
                <div>
                  <strong>Economic Warfare:</strong> Monopolizing information or altering economic data to disrupt an adversary's economy.
                </div>
                <div>
                  <strong>Cyber Warfare:</strong> The use of information systems against virtual personas to achieve military or strategic objectives.
                </div>
              </div>

              <!-- Section 4 -->
              <div class="glass-card">
                <h2>4. Hacking Concepts and Threat Actors</h2>
                <p>Hacking in computer security refers to exploiting vulnerabilities and compromising security controls to gain unauthorized or inappropriate access to system resources. The individuals conducting these activities are classified into various groups based on their intent, authorization, and affiliation.</p>
                
                <h3>Hacker Classes</h3>
                <div class="u-grid">
                  <div>
                    <div class="u-flex">
                      <div></div>
                      <strong>White Hat Hackers</strong>
                    </div>
                    <p>Authorized professionals hired to conduct penetration tests, identify vulnerabilities, and improve organizational security posture. They operate with strict consent.</p>
                  </div>

                  <div>
                    <div class="u-flex">
                      <div></div>
                      <strong>Black Hat Hackers</strong>
                    </div>
                    <p>Malicious actors who breach systems without authorization for financial gain, data theft, or destruction. Also known as crackers.</p>
                  </div>

                  <div>
                    <div class="u-flex">
                      <div></div>
                      <strong>Gray Hat Hackers</strong>
                    </div>
                    <p>Individuals who operate in a moral gray area. They may hack systems without permission to find bugs, but usually report them to the owner rather than exploiting them maliciously.</p>
                  </div>

                  <div>
                    <div class="u-flex">
                      <div></div>
                      <strong>Script Kiddies</strong>
                    </div>
                    <p>Inexperienced individuals who use pre-written hacking tools, scripts, and software without understanding the underlying mechanics of the attacks.</p>
                  </div>

                  <div>
                    <div class="u-flex">
                      <div></div>
                      <strong>State-Sponsored Hackers</strong>
                    </div>
                    <p>Highly skilled operators funded by national governments (APTs) targeting critical infrastructure, defense secrets, and intellectual property of rival nations.</p>
                  </div>

                  <div>
                    <div class="u-flex">
                      <div></div>
                      <strong>Hacktivists</strong>
                    </div>
                    <p>Individuals or groups who launch cyberattacks (typically DDoS or website defacements) to promote a political, social, or religious agenda.</p>
                  </div>

                  <div>
                    <div class="u-flex">
                      <div></div>
                      <strong>Suicide Hackers</strong>
                    </div>
                    <p>Individuals who aim to bring down critical infrastructure for a cause, without worrying about facing jail terms or other punishments.</p>
                  </div>

                  <div>
                    <div class="u-flex">
                      <div></div>
                      <strong>Cyber Terrorists</strong>
                    </div>
                    <p>Individuals with a wide range of skills who are motivated by religious or political beliefs to create severe fear by disrupting large-scale computer networks.</p>
                  </div>
                </div>
              </div>

              <!-- Section 5 -->
              <h2>5. Ethical Hacking Concepts & Necessity</h2>
              <p>Ethical hacking is necessary because it allows organizations to preemptively identify vulnerabilities and anticipate attack vectors. "To beat a hacker, you need to think like one."</p>
              
              <div>
                <h3>Why Organizations Hire Ethical Hackers</h3>
                <ul>
                  <li>To uncover vulnerabilities in systems and explore their potential as a security risk.</li>
                  <li>To analyze and strengthen the organization's overall security posture.</li>
                  <li>To safeguard customer data and prevent catastrophic financial or reputational loss.</li>
                  <li>To test the responsiveness of the internal incident response team (Blue Team).</li>
                </ul>
              </div>

              <p><strong>Scope and Limitations:</strong> Ethical hackers operate strictly within the defined scope outlined by the organization. The most critical distinction between an ethical hacker and a malicious actor is <strong>consent</strong>. Ethical hacking requires formal, written permission (Rules of Engagement).</p>

              <!-- Section 6 -->
              <h2>6. Hacking Methodologies and Frameworks</h2>
              <p>Professional offensive operations follow strict, repeatable methodologies.</p>
              
              <h3>The 5 Phases of Hacking</h3>
              <div class="u-flex">
                <div class="u-flex">
                  <div>01</div>
                  <div>
                    <h4>Reconnaissance (Footprinting)</h4>
                    <p>Gathering information about the target prior to the attack. Can be Passive (OSINT, WHOIS) or Active (interacting with the target server).</p>
                  </div>
                </div>
                <div class="u-flex">
                  <div>02</div>
                  <div>
                    <h4>Scanning & Enumeration</h4>
                    <p>Using the recon data to identify specific vulnerabilities, open ports, OS versions, and network topology using tools like Nmap.</p>
                  </div>
                </div>
                <div class="u-flex">
                  <div class="u-red">03</div>
                  <div>
                    <h4>Gaining Access</h4>
                    <p>The exploitation phase. The attacker bypasses security controls, executes code, escalates privileges, and extracts data.</p>
                  </div>
                </div>
                <div class="u-flex">
                  <div>04</div>
                  <div>
                    <h4>Maintaining Access</h4>
                    <p>Ensuring persistence in the compromised environment using backdoors, rootkits, or trojans to survive reboots.</p>
                  </div>
                </div>
                <div class="u-flex">
                  <div>05</div>
                  <div>
                    <h4>Clearing Tracks</h4>
                    <p>Deleting logs, modifying registry entries, and hiding malicious artifacts to evade detection and maintain uninhibited access.</p>
                  </div>
                </div>
              </div>

              <h3>Cyber Kill Chain Methodology</h3>
              <p>Developed by Lockheed Martin, the Cyber Kill Chain is a component of intelligence-driven defense for the identification and prevention of malicious intrusion activities. It provides a seven-phase protection mechanism and greater insight into adversary TTPs.</p>
              <div class="u-flex">
                <div class="u-flex">
                  <div>1</div>
                  <div><h4>Reconnaissance</h4><p>Gathering information about the target, searching the internet, social engineering, performing WHOIS/DNS footprinting, and scanning for open ports and services.</p></div>
                </div>
                <div class="u-flex">
                  <div>2</div>
                  <div><h4>Weaponization</h4><p>Creating a tailored deliverable malicious payload using an exploit and a backdoor. The adversary may craft phishing campaigns or leverage exploit kits based on identified vulnerabilities.</p></div>
                </div>
                <div class="u-flex">
                  <div>3</div>
                  <div><h4>Delivery</h4><p>Transmitting the weaponized payload to the victim via email attachments, malicious links, compromised websites, or USB drives.</p></div>
                </div>
                <div class="u-flex">
                  <div class="u-red">4</div>
                  <div><h4>Exploitation</h4><p>Triggering the malicious code to exploit a vulnerability in the OS, application, or server on the target system.</p></div>
                </div>
                <div class="u-flex">
                  <div>5</div>
                  <div><h4>Installation</h4><p>Installing backdoors and maintaining persistence using encryption and evasion techniques to hide from security controls.</p></div>
                </div>
                <div class="u-flex">
                  <div>6</div>
                  <div><h4>Command and Control (C2)</h4><p>Establishing a two-way encrypted communication channel between the victim's system and the adversary-controlled server for remote exploitation.</p></div>
                </div>
                <div class="u-flex">
                  <div>7</div>
                  <div><h4>Actions on Objectives</h4><p>The adversary accomplishes their intended goals, data exfiltration, service disruption, or using the compromised system as a launchpad for further attacks.</p></div>
                </div>
              </div>

              <!-- MITRE ATT&CK -->
              <div class="glass-card">
                <h3>MITRE ATT&amp;CK Framework</h3>
                <p>MITRE ATT&amp;CK is a globally accessible knowledge base of adversary tactics and techniques based on real-world observations. It is used as a foundation for developing specific threat models and methodologies. The framework contains 14 tactic categories derived from the later stages of the Cyber Kill Chain.</p>
                <div class="u-grid u-grid-2">
                  <div>Reconnaissance</div>
                  <div>Resource Development</div>
                  <div>Initial Access</div>
                  <div>Execution</div>
                  <div>Persistence</div>
                  <div>Privilege Escalation</div>
                  <div>Defense Evasion</div>
                  <div>Credential Access</div>
                  <div>Discovery</div>
                  <div>Lateral Movement</div>
                  <div>Collection</div>
                  <div>Command and Control</div>
                  <div>Exfiltration</div>
                  <div>Impact</div>
                </div>
                <p><strong>Use Cases:</strong> Prioritize defense capabilities, conduct alternatives analysis, determine security coverage, describe intrusion events using common references, identify adversary tradecraft commonalities, and connect mitigations with weaknesses.</p>
              </div>

              <!-- Diamond Model -->
              <div class="glass-card">
                <h3>Diamond Model of Intrusion Analysis</h3>
                <p>The Diamond Model offers a framework for identifying clusters of correlated events in any intrusion activity. It consists of four core features that, when arranged by their relationships, form a diamond-shaped structure.</p>
                <div class="u-grid u-grid-2">
                  <div>
                    <strong class="u-red">Adversary</strong>
                    <span>The opponent "who" was behind the attack, an individual, insider, or competing organization.</span>
                  </div>
                  <div>
                    <strong>Victim</strong>
                    <span>The target "where" the attack was performed, a person, organization, IP address, domain, or email.</span>
                  </div>
                  <div>
                    <strong>Capability</strong>
                    <span>"How" the attack was performed, strategies, tools, and techniques (e.g., brute forcing, ransomware).</span>
                  </div>
                  <div>
                    <strong>Infrastructure</strong>
                    <span>"What" the adversary used to reach the victim, hardware, software, C2 servers, email servers.</span>
                  </div>
                </div>
                <p><strong>Extended Model:</strong> Adds <em>socio-political</em> meta-features (adversary-victim relationship, motivation) and <em>technology</em> meta-features (infrastructure-capability relationship). Additional event meta-features include timestamp, phase, result, direction, methodology, and resources.</p>
              </div>

              <!-- Indicators of Compromise -->
              <h3>Indicators of Compromise (IoCs)</h3>
              <p>IoCs are clues, artifacts, and forensic data found on a network or OS that indicate a potential intrusion or malicious activity. They are divided into four categories:</p>
              <div class="u-grid u-grid-2">
                <div><strong>Email Indicators</strong><br><span>Sender address, subject lines, malicious attachments or links.</span></div>
                <div><strong>Network Indicators</strong><br><span>Malicious URLs, domain names, suspicious IP addresses.</span></div>
                <div><strong class="u-red">Host-Based Indicators</strong><br><span>Filenames, file hashes, registry keys, DLLs, mutex objects.</span></div>
                <div><strong>Behavioral Indicators</strong><br><span>Code injection into memory, scripts running from applications, unusual PowerShell execution.</span></div>
              </div>
              <p><strong>Key IoCs to monitor:</strong> Unusual outbound traffic, privileged account anomalies, geographical anomalies, multiple login failures, increased database reads, mismatched port-application traffic, suspicious registry changes, unusual DNS requests, and signs of DDoS activity.</p>

              <!-- Adversary Behavioral Identification -->
              <h3>Adversary Behavioral Identification</h3>
              <p>Identifying common adversary behaviors enhances detection capabilities. Key behaviors to monitor include:</p>
              <ul>
                <li><strong>Internal Reconnaissance:</strong> Enumeration of systems, hosts, processes, and unusual Batch/PowerShell commands.</li>
                <li><strong>Use of PowerShell:</strong> Automating data exfiltration; detected by checking transcript logs and Windows Event logs.</li>
                <li><strong>Unspecified Proxy Activities:</strong> Multiple domains pointing to the same host for quick switching to avoid detection.</li>
                <li><strong>Command-Line Interface Abuse:</strong> Browsing files, modifying content, creating accounts, and downloading malware via CLI.</li>
                <li><strong>HTTP User Agent Modification:</strong> Altering user agent fields to communicate with compromised systems.</li>
                <li><strong>C2 Server Communication:</strong> Encrypted outbound connections to adversary-controlled infrastructure.</li>
                <li><strong>DNS Tunneling:</strong> Obfuscating malicious traffic within legitimate DNS requests for data exfiltration.</li>
                <li><strong>Web Shell Deployment:</strong> Creating shells within websites for remote server access and file manipulation.</li>
                <li><strong>Data Staging:</strong> Collecting and combining sensitive data before exfiltration or destruction.</li>
              </ul>

              <!-- Section 7 -->
              <div class="glass-card">
                <h2>7. Information Security Controls</h2>
                <p>Information security controls prevent unwanted events and reduce risk to an organization's information assets. The core concepts critical to information security are confidentiality, integrity, and availability; the concepts related to access are authentication, authorization, and non-repudiation.</p>
                
                <h3>Information Assurance (IA)</h3>
                <p>IA refers to the assurance of integrity, availability, confidentiality, and authenticity of information during usage, processing, storage, and transmission. Key processes include:</p>
                <ul>
                  <li>Developing local policy and guidance to maintain systems at optimal security levels</li>
                  <li>Designing network and user authentication strategies</li>
                  <li>Identifying network vulnerabilities and threats through regular assessments</li>
                  <li>Applying appropriate information assurance controls</li>
                  <li>Performing Certification and Accreditation (C&amp;A) of information systems</li>
                </ul>

                <h3>Continual/Adaptive Security Strategy</h3>
                <p>Organizations should adopt an adaptive security strategy involving four continuous activities:</p>
                <div class="u-grid u-grid-2">
                  <div>
                    <strong>01. Protection</strong>
                    <p>Defense-in-depth strategies, endpoint/network/data protection, security policies, firewalls, and IDS.</p>
                  </div>
                  <div>
                    <strong>02. Detection</strong>
                    <p>Continuous threat monitoring, network traffic analysis, and packet sniffing to identify abnormalities.</p>
                  </div>
                  <div>
                    <strong class="u-red">03. Response</strong>
                    <p>Incident response, investigation, containment, impact mitigation, and eradication of root causes.</p>
                  </div>
                  <div>
                    <strong>04. Prediction</strong>
                    <p>Risk and vulnerability assessment, attack surface analysis, and consuming threat intelligence data.</p>
                  </div>
                </div>

                <h3>Defense-in-Depth</h3>
                <p>A security strategy using multiple protection layers throughout an information system. If one layer fails, another prevents the threat from reaching its target. Layers include:</p>
                <ul>
                  <li>Policies, Procedures, and Awareness</li>
                  <li>Physical Security</li>
                  <li>Perimeter Security (Firewalls, IPS/IDS)</li>
                  <li>Internal Network Security (VLANs, NAC)</li>
                  <li>Host Security (Antivirus, EDR, OS hardening)</li>
                  <li>Application Security (WAF, Code Review)</li>
                  <li>Data Security (Encryption, DLP)</li>
                </ul>

                <h3>Risk Management</h3>
                <p>Risk management is the process of identifying, assessing, responding to, and implementing controls to manage potential effects of risk. <strong>RISK = Threat × Vulnerability × Asset Value</strong>.</p>
                <p>Risk levels range from <em>Extreme</em> (immediate action required) to <em>Low</em> (preventive steps). The four key phases are:</p>
                <ol>
                  <li><strong>Risk Identification:</strong> Identify sources, causes, and consequences of internal/external risks before they cause harm.</li>
                  <li><strong>Risk Assessment:</strong> Assess the likelihood and impact of identified risks; assign priorities for mitigation.</li>
                  <li><strong>Risk Treatment:</strong> Select and implement appropriate controls based on severity, cost, and likelihood of success.</li>
                  <li><strong>Risk Tracking &amp; Review:</strong> Ensure appropriate controls are in place, monitor for new risks, and evaluate strategy performance.</li>
                </ol>
              </div>

              <!-- Cyber Threat Intelligence -->
              <div class="glass-card">
                <h3>Cyber Threat Intelligence (CTI)</h3>
                <p>CTI is the collection and analysis of information about threats and adversaries, drawing patterns that provide the ability to make knowledgeable decisions for preparedness, prevention, and response against cyberattacks. It converts unknown threats into known threats.</p>
                <h4>Types of Threat Intelligence</h4>
                <div class="u-grid u-grid-2">
                  <div>
                    <strong>Strategic</strong>
                    <p>High-level information on changing risks, attack trends, and financial impact. Consumed by executives and CISO.</p>
                  </div>
                  <div>
                    <strong>Tactical</strong>
                    <p>Information on attacker TTPs, malware, campaigns, techniques. Consumed by IT/SOC managers and administrators.</p>
                  </div>
                  <div>
                    <strong>Operational</strong>
                    <p>Information on specific incoming attacks, attacker methodologies, and past malicious activities. Consumed by security managers and network defenders.</p>
                  </div>
                  <div>
                    <strong>Technical</strong>
                    <p>Specific indicators of compromise, malicious IPs, domains, file hashes. Consumed by SOC staff and IR teams.</p>
                  </div>
                </div>
                <h4>Threat Intelligence Lifecycle</h4>
                <ol>
                  <li><strong>Planning &amp; Direction:</strong> Define intelligence requirements, form the team, and create a collection plan.</li>
                  <li><strong>Collection:</strong> Gather data from OSINT, HUMINT, IMINT, SIGINT, and other sources.</li>
                  <li><strong>Processing &amp; Exploitation:</strong> Convert raw data into usable format using structuring, decryption, parsing, and filtering.</li>
                  <li><strong>Analysis &amp; Production:</strong> Combine sources, apply reasoning techniques, and elevate analyzed information to actionable intelligence.</li>
                  <li><strong>Dissemination &amp; Integration:</strong> Deliver intelligence at strategic, tactical, operational, and technical levels. Collect feedback to improve the cycle.</li>
                </ol>
              </div>

              <!-- Threat Modeling -->
              <h3>Threat Modeling</h3>
              <p>A risk assessment approach for analyzing application security by capturing, organizing, and analyzing all relevant information. The five-step process:</p>
              <ol>
                <li><strong>Identify Security Objectives:</strong> Define goals for confidentiality, integrity, and availability. Determine compliance requirements.</li>
                <li><strong>Application Overview:</strong> Identify components, data flows, trust boundaries, roles, key usage scenarios, technologies, and security mechanisms.</li>
                <li><strong>Decompose the Application:</strong> Break down trust boundaries, data flows, entry points, and exit points to find detailed threats.</li>
                <li><strong>Identify Threats:</strong> Use question-driven approaches and frameworks like <strong>STRIDE</strong> to identify threats:
                  <ul>
                    <li><strong>S</strong>poofing Identity (Authenticity)</li>
                    <li><strong>T</strong>ampering with Data (Integrity)</li>
                    <li><strong>R</strong>epudiation (Non-Repudiation)</li>
                    <li><strong>I</strong>nformation Disclosure (Confidentiality)</li>
                    <li><strong>D</strong>enial of Service (Availability)</li>
                    <li><strong>E</strong>levation of Privilege (Authorization)</li>
                  </ul>
                </li>
                <li><strong>Identify Vulnerabilities:</strong> Find weaknesses related to the identified threats using vulnerability categories.</li>
              </ol>

              <!-- Incident Management -->
              <div class="glass-card">
                <h3>Incident Management &amp; Response</h3>
                <p>Incident management is a set of defined processes to identify, analyze, prioritize, and resolve security incidents to restore normal operations and prevent recurrence. Incident Handling and Response (IH&amp;R) involves organized, careful steps when reacting to a security incident.</p>
                <h4 class="u-red">IH&amp;R Process Steps</h4>
                <div class="u-flex">
                  <div class="u-flex"><strong class="u-red">1.</strong> <span><strong>Preparation</strong>: Audit resources, define policies, build and train the incident response team.</span></div>
                  <div class="u-flex"><strong class="u-red">2.</strong> <span><strong>Incident Recording</strong>: Initial reporting, recording, and assigning the incident with proper communication plans.</span></div>
                  <div class="u-flex"><strong class="u-red">3.</strong> <span><strong>Incident Triage</strong>: Analyze, validate, categorize, and prioritize based on attack type, severity, and impact.</span></div>
                  <div class="u-flex"><strong class="u-red">4.</strong> <span><strong>Notification</strong>: Inform stakeholders including management, vendors, and clients.</span></div>
                  <div class="u-flex"><strong class="u-red">5.</strong> <span><strong>Containment</strong>: Prevent the spread of infection to other organizational assets.</span></div>
                  <div class="u-flex"><strong class="u-red">6.</strong> <span><strong>Evidence Gathering &amp; Forensics</strong>: Collect evidence and submit for investigation.</span></div>
                  <div class="u-flex"><strong class="u-red">7.</strong> <span><strong>Eradication</strong>: Remove root cause and close all attack vectors.</span></div>
                  <div class="u-flex"><strong class="u-red">8.</strong> <span><strong>Recovery</strong>: Restore affected systems, services, and data.</span></div>
                  <div class="u-flex"><strong class="u-red">9.</strong> <span><strong>Post-Incident Activities</strong>: Documentation, impact assessment, policy revision, investigation closure, and disclosure.</span></div>
                </div>
              </div>

              <!-- AI/ML in Cybersecurity -->
              <h3>Role of AI &amp; Machine Learning in Cybersecurity</h3>
              <p>ML is an unsupervised self-learning system that defines what a normal network looks like and reports deviations or anomalies in real-time. AI and ML help identify new exploits and weaknesses for faster mitigation.</p>
              <div class="u-grid u-grid-2">
                <div><strong>Supervised Learning</strong>: Algorithms using labeled training data to learn differences between labels. Includes classification and regression.</div>
                <div><strong>Unsupervised Learning</strong>: Algorithms using unlabeled data to deduce categories. Includes clustering and dimensionality reduction.</div>
              </div>
              <p><strong>How AI/ML Prevent Cyber Attacks:</strong></p>
              <ul>
                <li><strong>Password Protection &amp; Authentication:</strong> AI improves biometric validations and face recognition.</li>
                <li><strong>Phishing Detection:</strong> AI/ML scan and identify phishing emails faster than humans and differentiate malicious from legitimate websites.</li>
                <li><strong>Threat Detection:</strong> ML constantly analyzes data to notify admins of imminent threats before systems are compromised.</li>
                <li><strong>Vulnerability Management:</strong> AI dynamically scans for vulnerabilities and predicts when exploitation might occur.</li>
                <li><strong>Behavioral Analytics:</strong> AI generates user patterns and alerts on suspicious deviations from normal usage.</li>
                <li><strong>Network Security:</strong> AI analyzes traffic and proposes efficient security policies by default.</li>
                <li><strong>AI-Based Antivirus:</strong> Uses anomaly detection instead of signature matching to detect suspicious program behavior.</li>
                <li><strong>Fraud &amp; Botnet Detection:</strong> ML algorithms identify fraudulent transactions and detect unauthorized intrusions that bypass traditional IDS.</li>
              </ul>

              <!-- Section 8 -->
              <h2>8. Information Security Laws and Standards</h2>
              <p>Laws are a system of rules enforced by a particular country or community to govern behavior. A Standard is a document established by consensus and approved by a recognized body that provides rules, guidelines, or characteristics for activities. Ethical hackers must operate strictly within legal boundaries.</p>

              <div class="u-flex">
                <!-- PCI-DSS -->
                <div>
                  <h3>Payment Card Industry Data Security Standard (PCI DSS)</h3>
                  <p>A proprietary information security standard for organizations handling cardholder information for major debit, credit, prepaid, ATM, and POS cards. It applies to all entities involved in payment card processing. Failure to meet requirements may result in fines or termination of processing privileges.</p>
                  <strong>Key Requirements:</strong>
                  <ul>
                    <li>Build and Maintain a Secure Network (Firewalls, no vendor defaults)</li>
                    <li>Protect Cardholder Data (Encryption at rest and in transit)</li>
                    <li>Maintain a Vulnerability Management Program (Antivirus, secure systems)</li>
                    <li>Implement Strong Access Control Measures (Unique IDs, physical restrictions)</li>
                    <li>Regularly Monitor and Test Networks</li>
                    <li>Maintain an Information Security Policy</li>
                  </ul>
                </div>

                <!-- ISO/IEC -->
                <div>
                  <h3>ISO/IEC Standards</h3>
                  <p>International standards for security management and implementation.</p>
                  <ul>
                    <li><strong>ISO/IEC 27001:2022</strong>: The framework for establishing, implementing, and continually improving an Information Security Management System (ISMS).</li>
                    <li><strong>ISO/IEC 27701:2019</strong>: Extends 27001 to include privacy management and protection of Personally Identifiable Information (PII).</li>
                    <li><strong>ISO/IEC 27002:2022</strong>: Outlines best practices and control objectives for cybersecurity (access control, cryptography).</li>
                    <li><strong>ISO/IEC 27018:2019</strong>: Code of practice for protecting PII in public cloud environments.</li>
                  </ul>
                </div>

                <!-- HIPAA -->
                <div>
                  <h3>Health Insurance Portability and Accountability Act (HIPAA)</h3>
                  <p>Provides federal protections for individually identifiable health information held by covered entities and business associates. Key rules include:</p>
                  <ul>
                    <li><strong>Privacy Rule:</strong> National standards to protect medical records and personal health information.</li>
                    <li><strong>Security Rule:</strong> Requires administrative, physical, and technical safeguards for electronically protected health information (ePHI).</li>
                    <li><strong>National Provider Identifier (NPI):</strong> A unique 10-digit identification number for covered health care providers.</li>
                  </ul>
                </div>

                <!-- SOX -->
                <div>
                  <h3>Sarbanes-Oxley Act (SOX)</h3>
                  <p>Enacted in 2002 to protect investors and the public by increasing the accuracy and reliability of corporate disclosures. It mandates reforms to enhance corporate responsibility, enhance financial disclosures, and combat accounting fraud. Title III requires senior executives to take individual responsibility for the accuracy of financial reports, and Title IV mandates internal controls to ensure report accuracy.</p>
                </div>

                <!-- GDPR -->
                <div>
                  <h3 class="u-red">General Data Protection Regulation (GDPR)</h3>
                  <p>One of the most stringent privacy and security laws globally, implemented by the EU in 2018. It imposes obligations on organizations anywhere in the world if they collect data related to people in the EU, levying fines reaching tens of millions of euros for violations.</p>
                  <strong>Data Protection Principles:</strong>
                  <ul>
                    <li>Lawfulness, fairness, and transparency</li>
                    <li>Purpose limitation (legitimate purposes only)</li>
                    <li>Data minimization (only as much data as necessary)</li>
                    <li>Accuracy (keep data up to date)</li>
                    <li>Storage limitation (store only as long as necessary)</li>
                    <li>Integrity and confidentiality (encryption)</li>
                    <li>Accountability (demonstrating compliance)</li>
                  </ul>
                </div>

                <!-- DMCA & FISMA & DPA -->
                <div>
                  <h3>Additional Key Legislation</h3>
                  <ul class="u-flex">
                    <li><strong>DMCA (Digital Millennium Copyright Act):</strong> Defines legal prohibitions against circumvention of technological protection measures employed by copyright owners.</li>
                    <li><strong>FISMA (Federal Information Security Management Act):</strong> A comprehensive framework for ensuring the effectiveness of information security controls over federal operations and assets in the US.</li>
                    <li><strong>DPA 2018 (Data Protection Act):</strong> The UK framework for data protection law, updated to replace the 1998 act and reflecting the UK's status outside the EU post-GDPR.</li>
                  </ul>
                </div>
              </div>

            </div>
            
            <div class="u-flex">
               <a href="/education" class="btn u-flex">
                 <span>&larr;</span> Back to Curriculum
               </a>
               <div>
                 <span>Next Module</span>
                 <a href="/education/module-2">Footprinting &amp; Reconnaissance &rarr;</a>
               </div>
            </div>
          </article>
        </div>
      </div>
    `
  }));
});

app.get('/education/module-2', (c) => {
  const jsonLd = jsonLdScript([
    {
      '@context': 'https://schema.org',
      '@type': 'LearningResource',
      '@id': `${siteUrl}/education/module-2#learning-resource`,
      name: 'Footprinting and Reconnaissance',
      headline: 'Module 2: Footprinting and Reconnaissance',
      description: 'A complete advanced guide to footprinting concepts, OSINT, search engine reconnaissance, internet research services, social networking OSINT, Whois, DNS, network and email footprinting, automation, AI-assisted analysis, and countermeasures.',
      url: `${siteUrl}/education/module-2`,
      isPartOf: { '@type': 'Course', name: 'Hack Lab Ethical Hacking Curriculum', url: `${siteUrl}/education` },
      learningResourceType: 'Course Module',
      educationalLevel: 'Intermediate',
      teaches: [
        'Passive and active footprinting',
        'Search engine reconnaissance',
        'Internet research services',
        'Social networking OSINT',
        'Whois and DNS footprinting',
        'Network and email reconnaissance',
        'Reconnaissance automation',
        'Footprinting countermeasures',
      ],
      publisher: { '@type': 'Organization', name: 'CyberDigest', url: siteUrl },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'CyberDigest', item: siteUrl },
        { '@type': 'ListItem', position: 2, name: 'Hack Lab', item: `${siteUrl}/education` },
        { '@type': 'ListItem', position: 3, name: 'Footprinting and Reconnaissance', item: `${siteUrl}/education/module-2` },
      ],
    },
  ]);

  return c.html(layout({
    title: 'Module 2: Footprinting and Reconnaissance - CyberDigest Hack Lab',
    description: 'Master ethical footprinting and reconnaissance with OSINT, search engines, Whois, DNS, network and email footprinting, automation, AI analysis, and countermeasures.',
    path: '/education/module-2',
    ogType: 'article',
    compact: true,
    head: jsonLd,
    body: `
      <div class="wrap"><div class="lab">
          <article class="post-page animate-in">
            <header class="post-page__header">
              <div class="post-page__meta"><span class="type-badge type-badge--article">Module 02</span></div>
              <h1 class="post-page__title">Footprinting and Reconnaissance</h1>
              <p class="post-page__summary">A complete, understandable guide to collecting, organizing, validating, and reducing publicly visible attack-surface information during authorized security assessments.</p>
            </header>

            <div class="post-content animate-in">

              <div class="glass-card">
                <h2>Ethical Scope</h2>
                <p>Footprinting is dual-use. The same techniques help defenders understand exposure and help attackers choose targets. In this lab, every technique must be used only on assets you own, assets in an approved training range, or targets covered by written authorization. The objective is to build a security profile, report risk clearly, and reduce exposure.</p>
              </div>

              <div class="glass-card">
                <h2>Learning Objectives</h2>
                <ol class="u-grid">
                  <li>Explain footprinting concepts.</li>
                  <li>Demonstrate footprinting through search engines.</li>
                  <li>Use internet research services for OSINT.</li>
                  <li>Understand social networking reconnaissance.</li>
                  <li>Use Whois footprinting techniques.</li>
                  <li>Use DNS footprinting techniques.</li>
                  <li>Understand network and email footprinting.</li>
                  <li>Recognize social engineering reconnaissance.</li>
                  <li>Automate footprinting with tools and AI-assisted analysis.</li>
                  <li>Apply practical countermeasures.</li>
                </ol>
              </div>

              <h2>1. Footprinting Concepts</h2>
              <p>Footprinting, also called reconnaissance, is the first structured phase of an ethical hacking engagement. The assessor gathers as much relevant information as possible about an organization, network, application, people, cloud footprint, and public infrastructure before deeper testing begins. When done methodically, footprinting produces a <strong>blueprint</strong>: a working map of the target's visible security profile.</p>
              <p>The blueprint does not prove that a system is vulnerable by itself. It shows where to look, which technologies are exposed, which business units exist, what domains and subdomains are active, where email flows, which providers are used, and which controls may be missing.</p>

              <div class="u-grid">
                <div>
                  <h3>Passive Footprinting</h3>
                  <p>Passive footprinting gathers stored or indexed information without directly touching the target's systems. It relies on search engines, public records, archived pages, breach-notification services, job posts, social networks, code repositories, certificate transparency logs, and other open sources.</p>
                  <p>It is quieter because the target usually does not see direct traffic from the assessor, but it may be incomplete or outdated.</p>
                </div>
                <div>
                  <h3>Active Footprinting</h3>
                  <p>Active footprinting interacts with target-controlled systems. DNS queries, traceroute, controlled port discovery, banner collection, and service validation can provide fresher and more accurate data.</p>
                  <p>Because active testing creates traffic and logs, it must be scheduled, scoped, and approved.</p>
                </div>
              </div>

              <h3>Information Collected During Footprinting</h3>
              <div class="u-grid">
                <div>
                  <strong>Organization Information</strong>
                  Employee names, roles, emails, phone numbers, locations, departments, partners, public links, news, press releases, legal records, patents, trademarks, and web technologies.
                </div>
                <div>
                  <strong>Network Information</strong>
                  Domains, subdomains, netblocks, IP addresses, hosting providers, DNS records, public routers, reachable services, firewall clues, and Whois records.
                </div>
                <div>
                  <strong>System Information</strong>
                  Web server platforms, operating systems when exposed, application frameworks, public email patterns, usernames in metadata, cloud services, and exposed login surfaces.
                </div>
              </div>

              <h3>Footprinting Threats</h3>
              <ul>
                <li><strong>Social engineering:</strong> Attackers use collected names, roles, vendors, and internal vocabulary to sound credible when contacting employees.</li>
                <li><strong>System and network attacks:</strong> Version numbers, exposed services, cloud buckets, and login portals help an attacker prioritize later exploitation attempts.</li>
                <li><strong>Information leakage:</strong> Documents, source code, backups, metadata, and public tickets can reveal sensitive internal details.</li>
                <li><strong>Corporate espionage:</strong> Competitors or hostile actors can use public information to infer strategy, pricing, partnerships, technologies, and product direction.</li>
              </ul>
              <p>A clean methodology keeps passive work, active validation, people OSINT, DNS, network mapping, reporting, and countermeasures separate so findings stay traceable.</p>

              <h2>2. Search Engine Footprinting</h2>
              <p>Search engines are often the richest passive reconnaissance source. Crawlers index web pages, PDFs, spreadsheets, images, cached content, exposed directories, old pages, login portals, and error messages. A defender uses the same visibility to discover what the public internet can learn about the organization.</p>
              <p>Useful search sources include Google, Bing, Yahoo, Ask, AOL, Baidu, Yandex, WolframAlpha, DuckDuckGo, Startpage, MetaGer, and eTools.ch. Results can reveal technology platforms, employee details, support portals, intranet naming patterns, file leaks, and contact information.</p>

              <h3>Advanced Search Operators</h3>
              <table>
                <tr><th>Operator</th><th>Purpose</th><th>Example</th></tr>
                <tr><td><code>site:</code></td><td>Restrict results to a domain.</td><td><code>site:example.com security</code></td></tr>
                <tr><td><code>inurl:</code> / <code>allinurl:</code></td><td>Find words in URLs.</td><td><code>inurl:login site:example.com</code></td></tr>
                <tr><td><code>intitle:</code> / <code>allintitle:</code></td><td>Find words in page titles.</td><td><code>intitle:"index of" site:example.com</code></td></tr>
                <tr><td><code>intext:</code></td><td>Find exact body text.</td><td><code>intext:"vpn configuration"</code></td></tr>
                <tr><td><code>filetype:</code></td><td>Find file extensions.</td><td><code>site:example.com filetype:pdf</code></td></tr>
                <tr><td><code>cache:</code>, <code>related:</code>, <code>info:</code></td><td>Inspect cached pages, related sites, and search metadata.</td><td><code>related:example.com</code></td></tr>
                <tr><td><code>before:</code> / <code>after:</code></td><td>Filter by publication date.</td><td><code>site:example.com after:2025-01-01</code></td></tr>
              </table>

              <p>Google hacking means combining operators into precise queries. It can uncover error messages, backup files, password-containing files, sensitive directories, network logs, exposed source code, login portals, IoT panels, VPN portals, and vulnerable server fingerprints. For example, a defender might search for public intranet references using <code>intitle:intranet inurl:intranet intext:"human resources"</code> against approved domains.</p>

              <div class="glass-card">
                <h3>Google Hacking Database</h3>
                <p>The Google Hacking Database, hosted by Exploit-DB, catalogs search patterns by category: footholds, files containing usernames, sensitive directories, web server detection, vulnerable files, vulnerable servers, error messages, files containing juicy information, files containing passwords, shopping information, network or vulnerability data, login portals, online devices, advisories, and known vulnerabilities.</p>
                <p>SearchSploit provides command-line access to Exploit-DB content for local or air-gapped research, but findings still require authorization and verification before any active testing.</p>
              </div>

              <h3>VPN, IoT, Image, Video, FTP, and Meta Search</h3>
              <p>Search engines can identify remote access surfaces such as SSL VPN portals, VPN configuration files, OpenVPN key patterns, and vendor-branded login pages. These are sensitive discoveries: in a defensive assessment, record the URL, exposure type, evidence, and business owner, then recommend access control and search deindexing where appropriate.</p>
              <p>Shodan, Censys, ZoomEye, BinaryEdge, and Fofa index internet-connected devices and services. They are useful for finding exposed VoIP systems, VPN endpoints, IoT devices, SCADA indicators, CCTV panels, open ports, banners, manufacturer names, and geographic hints. Reverse image search, Google Advanced Image Search, TinEye, Bing Images, Pinterest image search, YouTube metadata tools, YouTube DataViewer, MW Metadata, EzGif, and VideoReverser.com can help validate images, facilities, timeframes, thumbnails, and reused profile pictures.</p>
              <p>FTP search engines and queries such as <code>intitle:"index of" inurl:ftp</code> can reveal indexed file repositories. Meta search engines aggregate results from multiple providers and may reduce search bias or improve privacy.</p>

              <h2>3. Internet Research Services</h2>
              <p>Internet research services enrich raw search results with domain, infrastructure, historical, people, and breach context. The goal is to discover assets and relationships that normal website browsing misses.</p>
              <h3>TLDs and Subdomains</h3>
              <p>Top-level domains and subdomains reveal business units, regions, environments, vendors, acquisitions, testing systems, and forgotten infrastructure. A subdomain like <code>dev</code>, <code>stage</code>, <code>vpn</code>, <code>mail</code>, <code>jira</code>, or <code>api</code> tells the assessor what kind of system may exist before touching it.</p>
              <ul>
                <li>Search engines can identify indexed subdomains with queries such as <code>site:example.com -inurl:www</code>.</li>
                <li>Netcraft provides hosting and technology intelligence.</li>
                <li>DNSdumpster maps DNS relationships and related hosts.</li>
                <li>Pentest-Tools Find Subdomains discovers subdomains, IP addresses, HTTP services, operating-system hints, and technologies.</li>
                <li>Sublist3r queries sources such as Baidu, Yahoo, Google, Bing, Ask, Netcraft, DNSdumpster, VirusTotal, and ThreatCrowd.</li>
              </ul>

              <h3>Archive.org and Historical Data</h3>
              <p>The Internet Archive's Wayback Machine stores old versions of web pages, media, documents, and software. Historical pages may contain deprecated endpoints, old naming conventions, former vendors, removed documents, or design details. Photon can crawl a site and include Wayback data to extract URLs and archived paths during an authorized assessment.</p>

              <h3>People Search, Job Sites, and Breach Awareness</h3>
              <p>People search services and job sites can reveal location, email formats, roles, hiring patterns, technology stacks, and vendor names. LinkedIn, Indeed, Glassdoor, Dice, Spokeo, Intelius, Pipl, Whitepages, BeenVerified, Hunter.io, Clearbit, DeHashed, Have I Been Pwned, Intelligence X, Sherlock, Social Analyzer, and Osintgram are commonly discussed in OSINT workflows.</p>
              <p>Job descriptions are especially useful for defenders because they often disclose real technologies: firewall brands, SIEM platforms, cloud providers, programming languages, EDR products, identity providers, and internal team structure. In a report, convert these observations into exposure risk and hiring-posting guidance rather than treating them as vulnerabilities by themselves.</p>

              <h2>4. Social Networking Footprinting</h2>
              <p>Social networks can expose personal information, work details, locations, relationships, photos, metadata, job history, skills, public repositories, and technical conversations. Major OSINT sources include LinkedIn, Facebook, X/Twitter, Instagram, GitHub, and Reddit.</p>
              <div class="u-grid">
                <div><strong>LinkedIn:</strong> Roles, reporting lines, departments, tools, certifications, hiring needs, and colleagues.</div>
                <div><strong>Facebook and Instagram:</strong> Events, check-ins, photos, location tags, badges, facilities, and personal context.</div>
                <div><strong>X/Twitter and Reddit:</strong> Real-time discussions, outages, complaints, conference activity, and technical hints.</div>
                <div><strong class="u-red">GitHub:</strong> Public code, usernames, email addresses in commits, internal package names, configuration examples, and accidental credential exposure.</div>
              </div>
              <p>Tools such as Sherlock, Social Analyzer, Osintgram, Twint, theHarvester, and Maltego CE help map usernames, profiles, emails, subdomains, and relationships. Defenders should use this to understand what an attacker can infer, then recommend social-media guidance, repository secret scanning, and privacy hardening.</p>

              <h2>5. Whois Footprinting</h2>
              <p>Whois records identify domain registration data: owner or privacy service, registrar, creation and expiration dates, authoritative name servers, administrative contacts, and technical contacts. Even when privacy protection hides personal details, registrar choices, dates, nameservers, and historical records can connect assets.</p>
              <p>Common services include the <code>whois</code> command, Whoxy, ViewDNS.info, DomainTools, WHOISXML API, IPinfo.io, and SecurityTrails. Historical Whois is useful because old records may predate privacy protection or infrastructure migrations.</p>
              <p>IP geolocation tools such as IPinfo.io, MaxMind GeoIP, IPGeolocation.io, and IP-API.com estimate country, region, city, ISP, organization, and coordinates. Treat geolocation as approximate unless confirmed by stronger evidence.</p>

              <h2>6. DNS Footprinting</h2>
              <p>DNS footprinting extracts records that describe how a domain resolves and where services are hosted. DNS is partly public by design, so defenders should assume attackers can see exposed records.</p>
              <table>
                <tr><th>Record</th><th>Meaning</th><th>Recon Value</th></tr>
                <tr><td>A / AAAA</td><td>IPv4 / IPv6 addresses.</td><td>Find hosted systems and providers.</td></tr>
                <tr><td>MX</td><td>Mail exchangers.</td><td>Identify email providers and security gateways.</td></tr>
                <tr><td>NS</td><td>Authoritative name servers.</td><td>Show DNS hosting and delegation.</td></tr>
                <tr><td>TXT</td><td>Text records such as SPF, DKIM, DMARC, and verification tokens.</td><td>Expose SaaS providers and email controls.</td></tr>
                <tr><td>SOA</td><td>Start of Authority.</td><td>Shows zone metadata and responsible DNS server.</td></tr>
                <tr><td>PTR</td><td>Reverse DNS.</td><td>Maps IPs back to names.</td></tr>
                <tr><td>SRV / CNAME</td><td>Service records and aliases.</td><td>Reveal services, identity providers, and cloud-hosted aliases.</td></tr>
              </table>
              <p>Tools include <code>dig</code>, <code>nslookup</code>, <code>host</code>, dnsrecon, dnsenum, fierce, MassDNS, dnscan, and public resolvers such as Cloudflare DNS. Reverse DNS can be performed with <code>dig -x 192.0.2.10</code> or <code>nslookup 192.0.2.10</code>. Bulk reverse lookups can be done with ReverseDNS.io, MXToolbox, and ViewDNS.info.</p>

              <h2>7. Network and Email Footprinting</h2>
              <p>Network footprinting validates routes, public services, and provider boundaries. Traceroute shows the path packets take to reach a destination and can reveal routers, hops, carrier networks, possible firewall boundaries, and latency changes. Common tools include traceroute, tracert, mtr, pathping, tcptraceroute, and Paris Traceroute.</p>
              <p>Email footprinting focuses on mail flow and authentication. Header analysis can show sending servers, relays, security gateways, and originating infrastructure. DNS records reveal SPF, DKIM, and DMARC posture. Tools such as MXToolbox, MailTester.com, Hunter.io, VoilaNorbert, Clearbit Connect, and EmailRep.io help assess mail configuration, address patterns, verification, and reputation.</p>
              <p>For defenders, the important output is not just a list of hosts. It is a map: which services are public, which provider owns each route, whether email authentication is strict, and where monitoring should alert.</p>

              <h2>8. Social Engineering Footprinting</h2>
              <p>Social engineering reconnaissance studies people, process, habits, trust relationships, and physical routines. The purpose in an ethical program is awareness, control testing, and risk reduction, not manipulation of real people outside approval.</p>
              <ul>
                <li><strong>Eavesdropping:</strong> Learning sensitive details from public conversations in places such as cafes, airports, public transport, or shared offices.</li>
                <li><strong>Shoulder surfing:</strong> Observing passwords, PINs, badges, documents, or screens.</li>
                <li><strong>Dumpster diving:</strong> Searching discarded material for documents, storage media, notes, org charts, invoices, or printed emails.</li>
                <li><strong>Impersonation:</strong> Pretending to be IT support, a vendor, a contractor, a new employee, or an authority figure.</li>
                <li><strong>Modern vectors:</strong> Vishing, smishing, pretexting, baiting with removable media, and tailgating into restricted areas.</li>
              </ul>
              <p>Countermeasure-focused reporting should identify what information made the pretext believable, which process allowed it, and which training, verification, badge, visitor, or disposal controls should change.</p>

              <h2>9. Automation, Advanced Tools, and AI</h2>
              <p>Modern reconnaissance produces too much data for manual tracking. Automation collects, normalizes, deduplicates, tags, screenshots, resolves, and prioritizes findings so the assessor can focus on verification and risk.</p>
              <div class="u-grid">
                <div><strong>Recon-ng:</strong> Modular Python framework for domains, contacts, credentials, and API integrations such as Shodan, Censys, and VirusTotal.</div>
                <div><strong>theHarvester:</strong> Email harvesting, subdomain enumeration, and virtual host checking across search and intelligence sources.</div>
                <div><strong>SpiderFoot:</strong> Automated OSINT platform with more than 200 modules, relationship visualization, and leak/vulnerability discovery.</div>
                <div><strong class="u-red">OWASP Amass:</strong> Deep attack-surface mapping using passive DNS, active resolution, archives, certificate transparency, and APIs.</div>
                <div><strong>Maltego:</strong> Visual link analysis for domains, DNS names, IPs, netblocks, people, emails, and social relationships.</div>
                <div><strong>Specialized tooling:</strong> Subfinder, Assetfinder, Findomain, Knockpy, Altdns, MassDNS, dnsx, PureDNS, httpx, httprobe, Waybackurls, Gau, Aquatone, EyeWitness, Gowitness, Naabu, Masscan, RustScan, Wappalyzer, Webanalyze, WhatWeb, GitHound, truffleHog, GitRob, ScoutSuite, Prowler, CloudMapper, CertSpotter, DarkSearch, Ahmia, OnionScan, DeHashed, HIBP, and Intelligence X.</div>
              </div>

              <h3>AI-Assisted Reconnaissance</h3>
              <p>AI can help create authorized search queries, summarize outputs, cluster subdomains, parse MassDNS results, identify unusual naming patterns, generate defensive reports, and turn tool output into executive summaries. It should not be used to create phishing pretexts, impersonation scripts, or instructions for unauthorized compromise.</p>
              <p>Good defensive prompts ask for categorization, validation checklists, exposure explanations, and remediation language. Example: <code>Summarize these authorized subdomain enumeration results, group assets by business function, flag likely staging systems, and draft remediation notes.</code></p>

              <h2>10. Footprinting Countermeasures</h2>
              <div class="u-grid">
                <div>
                  <h3>Organizational Controls</h3>
                  <ul>
                    <li>Minimize public information exposure on websites, documents, and press material.</li>
                    <li>Train employees to recognize social engineering, protect personal details, and dispose of sensitive documents properly.</li>
                    <li>Restrict staging, test, and deprecated subdomains with authentication, IP controls, or removal.</li>
                    <li>Define social media policies, privacy expectations, and geotagging restrictions.</li>
                    <li>Implement SPF, DKIM, DMARC, phishing training, and email filtering.</li>
                  </ul>
                </div>
                <div>
                  <h3>Technical Controls</h3>
                  <ul>
                    <li>Use Whois privacy protection and privacy-enabled registrars.</li>
                    <li>Apply DNSSEC, split-horizon DNS, and regular DNS record audits.</li>
                    <li>Hide origin infrastructure with CDN/WAF where appropriate and block unnecessary traceroute responses.</li>
                    <li>Harden web servers by removing default pages, verbose errors, directory indexing, old backups, and development files.</li>
                    <li>Audit cloud storage, IAM policies, exposed API keys, and public buckets.</li>
                    <li>Secure IoT with changed defaults, reduced services, segmented networks, and firmware updates.</li>
                    <li>Use <code>noindex</code>, careful <code>robots.txt</code>, cache removal requests, and Google Alerts for leak monitoring.</li>
                  </ul>
                </div>
              </div>

              <div class="glass-card">
                <h2>Modern Footprinting Workflow</h2>
                <h3>Phase 1: Passive Reconnaissance</h3>
                <ol>
                  <li><strong>Target identification:</strong> Define the main domain, brands, subsidiaries, acquisitions, and approved scope.</li>
                  <li><strong>Domain enumeration:</strong> Use Amass, Subfinder, Assetfinder, certificate transparency, Waybackurls, and Gau.</li>
                  <li><strong>Technology fingerprinting:</strong> Use Wappalyzer, httpx, Shodan, Censys, and GitHub review to identify stacks and exposed services.</li>
                  <li><strong>People and social OSINT:</strong> Review LinkedIn, theHarvester, Sherlock, Hunter.io, breach exposure services, and public repositories.</li>
                  <li><strong>Leaked data awareness:</strong> Check paste, breach, and dark-web intelligence sources where the engagement scope and law allow it.</li>
                </ol>
                <h3>Phase 2: Active Reconnaissance</h3>
                <ol>
                  <li><strong>DNS enumeration:</strong> Resolve records, attempt authorized zone-transfer checks, and validate discovered names.</li>
                  <li><strong>Network mapping:</strong> Use traceroute/MTR and approved port discovery to understand public exposure.</li>
                  <li><strong>Web application mapping:</strong> Crawl authorized sites, inspect JavaScript for endpoints, and document API surfaces.</li>
                  <li><strong>Validation:</strong> Screenshot, tag, deduplicate, and correlate findings with known risks.</li>
                </ol>
                <h3>Phase 3: AI-Enhanced Analysis</h3>
                <ol>
                  <li>Summarize tool output into findings, evidence, affected assets, and recommended fixes.</li>
                  <li>Identify high-value assets and likely attack paths for defensive prioritization.</li>
                  <li>Create clear reports for technical teams and leadership without exposing unnecessary sensitive data.</li>
                </ol>
              </div>

              <h2>Key Takeaways</h2>
              <ol>
                <li>Footprinting is the foundation of ethical hacking because later testing depends on the accuracy of early information.</li>
                <li>Passive footprinting is quieter but may be incomplete or stale.</li>
                <li>Active footprinting is more accurate but creates logs and must be authorized.</li>
                <li>Modern reconnaissance relies heavily on automation and correlation across many sources.</li>
                <li>AI is useful for query generation, dataset analysis, clustering, and report writing, but must remain within ethical scope.</li>
                <li>The attack surface now includes cloud, IoT, APIs, mobile apps, public code, SaaS, identity providers, and employee social profiles.</li>
                <li>Countermeasures must be proactive: audit public information, reduce exposed assets, train staff, monitor leaks, and harden DNS, email, cloud, web, and device controls.</li>
              </ol>

            </div>

            <div class="u-flex">
               <a href="/education/module-1" class="btn u-flex">
                 <span>&larr;</span> Previous Module
               </a>
               <div>
                 <span>Next Module</span>
                 <span>Scanning Networks &rarr;</span>
               </div>
            </div>
          </article>
        </div>
      </div>
    `
  }));
});

app.get('/post/:slug', async (c) => {
  const slug = c.req.param('slug');
  const post = await safePosts(() => getPostBySlug(c.env.DB, slug), null as PostWithTags | null);
  if (!post) return c.redirect('/');
  const relatedPosts = await safePosts(() => getPostsByType(c.env.DB, post.type, 4), [] as Post[]);
  const related = relatedPosts.filter((item) => item.slug !== post.slug).slice(0, 3);
  const s = scoreOf(post);
  const exploited = reportsExploitation(post);
  const jsonLd = jsonLdScript({ '@context': 'https://schema.org', '@type': 'Article', headline: nd(post.title), description: nd(post.summary), datePublished: post.published_at, author: { '@type': 'Organization', name: 'CyberDigest' }, publisher: { '@type': 'Organization', name: 'CyberDigest' }, url: `${siteUrl}/post/${post.slug}`, keywords: post.tags.join(', ') });

  const rail = `<aside class="post__rail" aria-label="At a glance"><p class="rail-label">At a glance</p>${s ? `<p class="numeral numeral--rail" data-count="${s.toFixed(1)}">${s.toFixed(1)}</p><p class="mono"><strong>${severityLabel(s)} severity</strong></p>` : '<p class="mono mute">Severity not rated</p>'}${facts(postFacts(post, post.sources.length || post.source_count))}</aside>`;

  const sources = post.sources.length
    ? `<p class="rail-label">Sources</p><ul class="aside-list">${post.sources.map((source: PostSource) => `<li><a href="${escapeAttr(source.source_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(source.source_name)}</a></li>`).join('')}</ul>`
    : '';
  const relatedHtml = related.length
    ? `<p class="rail-label">Also read</p><ul class="aside-list">${related.map((item) => `<li class="rel"><a href="/post/${encodeURIComponent(item.slug)}">${escapeHtml(nd(item.title))}</a></li>`).join('')}</ul>`
    : '';

  return c.html(layout({
    title: `${nd(post.title)} | CyberDigest`,
    description: nd(post.summary),
    path: `/post/${post.slug}`,
    ogType: 'article',
    head: jsonLd,
    body: `<div class="wrap"><div class="post">${rail}
      <article class="post__article"><span class="kicker">${TYPE_LABEL[post.type]}${exploited ? ' · reported exploited' : ''}</span><h1 class="post__title">${escapeHtml(nd(post.title))}</h1><p class="post__deck">${escapeHtml(nd(post.summary))}</p>
        <div class="byline mono"><time datetime="${escapeAttr(post.published_at)}">Filed ${escapeHtml(formatDate(post.published_at, true))}</time><span>${post.sources.length || post.source_count} source${(post.sources.length || post.source_count) === 1 ? '' : 's'}</span><span>${readMinutes(post.content)} min read</span></div>
        <div class="prose">${safeHtml(nd(post.content))}</div>
        ${post.tags.length ? `<div class="tags">${post.tags.map((t: string) => `<a href="/tags/${encodeURIComponent(t)}">#${escapeHtml(t)}</a>`).join('')}</div>` : ''}
      </article>
      <aside class="post__aside" aria-label="Sources and related">${sources}${relatedHtml}</aside></div></div>`,
  }));
});

app.get('/tags/:tag', async (c) => {
  const tag = decodeURIComponent(c.req.param('tag'));
  const posts = await safePosts(() => getPostsByTag(c.env.DB, tag, 40), [] as Post[]);
  return c.html(layout({
    title: `#${tag} | CyberDigest`,
    path: `/tags/${encodeURIComponent(tag)}`,
    body: `<div class="wrap"><header class="page-head"><span class="kicker">Tag</span><h1>#${escapeHtml(tag)}</h1></header>${posts.length ? `<div class="section">${ledger(posts)}</div>` : '<p class="empty">No posts carry this tag yet.</p>'}</div>`,
  }));
});

app.get('/archive', async (c) => {
  const groups = await safePosts(() => getArchiveDates(c.env.DB), [] as { date: string; count: number }[]);
  const sections = await Promise.all(groups.slice(0, 45).map(async (group) => {
    const posts = await safePosts(() => getPostsByDate(c.env.DB, group.date), [] as Post[]);
    return `<section class="ledger-group"><h2>${escapeHtml(formatDate(group.date, true))}</h2>${ledger(posts, false)}</section>`;
  }));
  return c.html(layout({
    title: 'Archive | CyberDigest',
    path: '/archive',
    body: `<div class="wrap"><header class="page-head"><span class="kicker">Archive</span><h1>Every edition</h1><p>The full run of filings, newest first.</p></header>${sections.join('') || '<p class="empty">Nothing in the archive yet.</p>'}</div>`,
  }));
});


app.get('/rss.xml', async (c) => {
  const posts = await safePosts(() => getLatestPosts(c.env.DB, 50), [] as Post[]);
  const items = posts.map((post) => `<item><title>${escapeHtml(nd(post.title))}</title><link>${siteUrl}/post/${encodeURIComponent(post.slug)}</link><guid>${siteUrl}/post/${encodeURIComponent(post.slug)}</guid><description>${escapeHtml(nd(post.summary))}</description><pubDate>${new Date(post.published_at).toUTCString()}</pubDate><category>${escapeHtml(post.type)}</category></item>`).join('');
  return c.body(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>CyberDigest</title><link>${siteUrl}</link><description>Automated daily cybersecurity intelligence.</description>${items}</channel></rss>`, 200, { 'content-type': 'application/rss+xml; charset=UTF-8' });
});

app.get('/sitemap.xml', async (c) => {
  const [posts, tags] = await Promise.all([
    safePosts(() => getLatestPosts(c.env.DB, 1000), [] as Post[]),
    safePosts(() => getAllTags(c.env.DB), [] as { name: string; count: number }[]),
  ]);
  
  const origin = new URL(c.req.url).origin;
  const now = new Date().toISOString();

  const staticPages = [
    { loc: '/', changefreq: 'hourly', priority: '1.0' },
    { loc: '/news', changefreq: 'hourly', priority: '0.9' },
    { loc: '/blog', changefreq: 'daily', priority: '0.8' },
    { loc: '/articles', changefreq: 'daily', priority: '0.8' },
    { loc: '/education', changefreq: 'weekly', priority: '0.8' },
    { loc: '/education/module-1', changefreq: 'monthly', priority: '0.75' },
    { loc: '/education/module-2', changefreq: 'monthly', priority: '0.75' },
    { loc: '/archive', changefreq: 'daily', priority: '0.7' },
  ];

  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
  xml += `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1" xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">\n`;

  for (const page of staticPages) {
    xml += `  <url>\n    <loc>${escapeHtml(origin + page.loc)}</loc>\n    <lastmod>${now}</lastmod>\n    <changefreq>${page.changefreq}</changefreq>\n    <priority>${page.priority}</priority>\n  </url>\n`;
  }

  for (const post of posts) {
    const pubDate = new Date(post.published_at);
    const lastmod = Number.isNaN(pubDate.getTime()) ? now : pubDate.toISOString();
    xml += `  <url>\n    <loc>${escapeHtml(origin + '/post/' + encodeURIComponent(post.slug))}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>never</changefreq>\n    <priority>0.6</priority>\n  </url>\n`;
  }

  for (const tag of tags) {
    xml += `  <url>\n    <loc>${escapeHtml(origin + '/tags/' + encodeURIComponent(tag.name))}</loc>\n    <lastmod>${now}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.5</priority>\n  </url>\n`;
  }

  xml += `</urlset>`;

  return c.body(xml, 200, {
    'content-type': 'application/xml; charset=UTF-8',
    'cache-control': 'public, max-age=3600'
  });
});

app.get('/robots.txt', (c) => {
  const origin = new URL(c.req.url).origin;
  return c.text(`User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`);
});

export const onRequest = handle(app);
