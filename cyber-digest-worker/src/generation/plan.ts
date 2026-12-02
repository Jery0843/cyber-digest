import type { FactSheet } from './facts';

export type PostKind = 'news' | 'blog' | 'article';

export interface Section {
  heading: string;
  instruction: string;
}

// The sections a post may contain are decided here, from the facts that exist.
// A section with nothing to say never appears, which is what stops filler and invented subtopics.
export function sectionPlan(type: PostKind, sheets: FactSheet[]): Section[] {
  const f = sheets[0];
  if (type === 'news') {
    const plan: Section[] = [{ heading: 'What happened', instruction: 'Two to four sentences: what was disclosed or observed, by whom, and whether it is being exploited. Use what_happened and exploited_in_wild only.' }];
    if (f.affected) plan.push({ heading: 'Who is affected', instruction: 'State the affected products and versions exactly as given in "affected". One short paragraph.' });
    if (f.attack_vector || f.impact) plan.push({ heading: 'How it works', instruction: 'One short paragraph from attack_vector and impact only. Do not describe steps that are not in the facts.' });
    if (f.fixed_in || f.mitigations.length) plan.push({ heading: 'What to do', instruction: 'A list in "bullets" of only the actions in "fixed_in" and "mitigations". Add nothing else.' });
    return plan;
  }
  if (type === 'blog') {
    const plan: Section[] = [
      { heading: 'The short version', instruction: 'Two sentences saying what this vulnerability is and why it was in the news. Use the facts only.' },
      { heading: 'How this kind of flaw works', instruction: 'Explain the general bug class named in the facts (for example a buffer overflow or an injection flaw) in plain language for a reader who has not met it. General explanation is allowed here, but do not state any version, endpoint, parameter, payload or step that is not in the facts. 100 to 180 words.' },
    ];
    if (f.affected || f.impact) plan.push({ heading: 'What it means in this case', instruction: 'Connect the explanation to this case using only affected and impact. One paragraph.' });
    if (f.fixed_in || f.mitigations.length) plan.push({ heading: 'What defenders should do', instruction: 'A bullet list of only the actions in "fixed_in" and "mitigations".' });
    return plan;
  }
  const plan: Section[] = [
    { heading: 'What we saw', instruction: 'One sentence per fact sheet, each naming the subject and what happened. No more than the sheets say.' },
    { heading: 'The pattern', instruction: 'What the sheets have in common (same vendor, same bug class, same attack route). Only state a pattern that is visible in the sheets; if there is a limit to what can be concluded, say so in one sentence.' },
  ];
  if (sheets.some((s) => s.fixed_in || s.mitigations.length)) plan.push({ heading: 'What to prioritise', instruction: 'A bullet list built only from the fixed_in and mitigations fields across the sheets, ordered with exploited_in_wild items first.' });
  return plan;
}

export const WRITER_RULES = `You write for working security people. Be specific, plain and short.

Rules:
- Use only the FACTS provided. Every number, version, name and claim must come from them.
- Write exactly the sections listed, in that order, using the exact heading text. No other sections, no introduction, no conclusion, no "Sources" section.
- Do not add generic security advice (patch regularly, segment networks, monitor logs, defense in depth) unless it is in the facts.
- Do not use em dashes. Use commas, colons or full stops.
- No filler or scene-setting ("in today's landscape", "it is important to note"). Every sentence must carry a fact.
- Length follows the facts. Short is correct when the facts are few.
- Plain text only inside strings. No HTML, no markdown.

Also return:
- "title": names the specific product, actor or topic and what happened. Under 90 characters. No hype words.
- "summary": one or two sentences, 45 words at most, that do not repeat the title.
- "tags": 3 to 5 specific tags (product, vendor, CVE id, bug class, actor). Never generic tags such as "Cybersecurity" or "Security".

Output JSON: {"title": string, "summary": string, "sections": [{"heading": string, "paragraphs": string[], "bullets": string[]}], "tags": string[]}
Use "bullets" only where a section calls for a list; otherwise leave it []. Never output empty strings.`;

export function buildWriterPrompt(type: PostKind, plan: Section[], sheets: FactSheet[]): string {
  const sections = plan.map((s, i) => `${i + 1}. "${s.heading}": ${s.instruction}`).join('\n');
  return `POST TYPE: ${type === 'blog' ? 'explainer' : type === 'article' ? 'analysis' : 'news briefing'}\n\nSECTIONS TO WRITE:\n${sections}\n\nFACTS (JSON):\n${JSON.stringify(sheets.length === 1 ? sheets[0] : sheets, null, 1)}`;
}
