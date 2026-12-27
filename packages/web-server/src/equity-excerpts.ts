import { createHash } from 'node:crypto';
import type { DiscoveryDocument } from '../../equity-data/src/discovery-types.js';
import type { Filing } from '../../equity-data/src/types.js';

/** Only optimize a positively requested, unambiguous latest filing or pair.
 * Other dates, custom scopes and optional filing searches stay in the planner. */
export function latestFilings(question: string, authorized: Filing[]) {
  if (
    !/最新|最近|latest|most recent/i.test(question) ||
    /(?:19|20)\d{2}|\bq_|不(?:要|用|必|查)|无需|禁止|不得|不许|仅用缓存|只用缓存|离线|\b(?:no|not|without|skip|avoid|exclude|except)\b/i.test(
      question,
    )
  )
    return [];
  const forms = [
    ...new Set(Array.from(question.matchAll(/\b10[- ]?([kq])\b/gi), (m) => '10-' + m[1]!.toUpperCase())),
  ];
  if (forms.length !== 1) return [];
  const pair = /(?:两|二|2)\s*(?:个|份|季|期|年)|\b(?:two|2)\b/i.test(question);
  if (
    !pair &&
    /(?:[三四五六七八九十3-9]\s*(?:个|份|季|期|年)|上[个一]?(?:季|期|份)|previous|prior)/i.test(question)
  )
    return [];
  const found = authorized.filter((f) => f.form === forms[0]).sort((a, b) => b.filed.localeCompare(a.filed));
  const count = pair ? 2 : 1;
  if (found.length < count || (pair && found[0]!.accession === found[1]!.accession)) return [];
  return found.slice(0, count);
}

export function sourceSpan(doc: DiscoveryDocument, start: number, end: number) {
  const text = doc.text.slice(start, end);
  const section = doc.sections.find((s) => s.start <= start && s.end > start)?.kind;
  return { start, section, text, hash: createHash('sha256').update(text).digest('hex') };
}

const gross = /毛利|gross (?:profit|margin)/i;
const operating = /(?:营业|经营)利[润潤]|operating (?:income|profit|loss)|income from operations/i;
const nonoperating = /非(?:经营|营业)|营业外|其他(?:收入|损益)|other income|non[- ]?operating|oi&e/i;
const net = /净利[润潤]|净收益|net (?:income|earnings)/i;
const causes = /driven by|primarily|due to|as a result of|partially offset|attributable|reflecting/i;
const changes = /increas|decreas|declin|grew|improved|reduc|fell|higher|lower/i;
const numerals = /^(?:\$|%|—|\(?-?[0-9][0-9,.]*\)?%?)$/;

/** Work against canonical source positions. An indexed chunk boundary may fall
 * in the middle of a sentence or between column headings and a statement row. */
export function financialExcerpts(doc: DiscoveryDocument, question: string) {
  const wantsGross = gross.test(question);
  const wantsOp = operating.test(question);
  const wantsOther = nonoperating.test(question);
  const wantsIncome = net.test(question) || wantsOther;
  if (!wantsGross && !wantsOp && !wantsIncome) return [];
  let start = 0;
  const lines = doc.text.split('\n').map((text, i) => {
    const row = { text, i, start, end: start + text.length };
    start = row.end + 1;
    return row;
  });
  type Line = (typeof lines)[number];
  const terms = [
    ...new Set(
      (question.toLowerCase().match(/[a-z][a-z0-9-]+/g) ?? []).filter(
        (t) =>
          !/^(?:gross|margin|operating|profit|income|other|net|loss|form|from|the|please|latest|and|for|of|to|in|as|on|or|by|report|compare|changes?)$/.test(
            t,
          ),
      ),
    ),
  ];
  if (/服务/.test(question)) terms.push('services');
  if (/产品/.test(question)) terms.push('products');
  const matches = (s: string) => terms.filter((t) => s.toLowerCase().includes(t)).length;
  const following = (l: Line, limit: number) => doc.text.slice(l.start, l.start + limit);
  const choose = (pattern: RegExp, rank: (l: Line) => number) => {
    let score = -1,
      result: Line | undefined;
    for (const l of lines) {
      if (!pattern.test(l.text)) continue;
      const n = rank(l);
      if (n > score) {
        result = l;
        score = n;
      }
    }
    return result;
  };
  const spans: ReturnType<typeof sourceSpan>[] = [];
  const add = (line: Line | undefined, end?: Line, cap = 1200) => {
    if (!line) return;
    const stop = end?.end ?? line.end;
    if (stop < line.start || stop - line.start > cap) return;
    if (spans.some((s) => line.start >= s.start && stop <= s.start + s.text.length)) return;
    spans.push(sourceSpan(doc, line.start, stop));
  };
  const tableThrough = (header: Line, row: Line | undefined) => {
    if (!row) return;
    let end = row.i;
    while (end + 1 < lines.length && numerals.test(lines[end + 1]!.text)) end++;
    if (end > row.i) add(header, lines[end], 1500);
  };
  const within = (line: Line, chars: number) =>
    lines.slice(line.i, line.i + 130).filter((l) => l.start < line.start + chars);
  const quarter = (s: string) => /three (?:months|and|month)|quarter ended/i.test(s);
  const narrative = (re: RegExp, scope?: string) =>
    choose(re, (l) => {
      if (
        scope &&
        !l.text
          .toLowerCase()
          .split(/\bgross (?:margin|profit)/, 1)[0]!
          .includes(scope)
      )
        return -1;
      const n = lines[l.i + 1]?.text ?? '';
      if (!changes.test(l.text) && !causes.test(l.text)) return -1;
      return (
        10 * matches(l.text) +
        6 * Number(causes.test(l.text) || causes.test(n)) +
        3 * Number(quarter(l.text)) +
        Number(/\d/.test(l.text))
      );
    });
  const explain = (line?: Line) => {
    if (!line) return;
    const next = lines[line.i + 1];
    add(
      line,
      next && !causes.test(line.text) && causes.test(next.text) && next.end - line.start < 1050 ? next : line,
    );
  };
  if (wantsGross) {
    const businesses = new Set<string>();
    const header = choose(/gross (?:margin|profit)/i, (l) => {
      const body = following(l, 700);
      if (!/in (?:millions|thousands|billions)/i.test(l.text) || !/20\d\d/.test(body)) return -1;
      return matches(l.text) + Number(/percentage/i.test(l.text));
    });
    if (header) {
      const block = within(header, 950);
      const rows = block.filter(
        (l) =>
          /^.{1,100}$/.test(l.text) && !numerals.test(l.text) && numerals.test(lines[l.i + 1]?.text ?? ''),
      );
      for (const row of rows) {
        const name = row.text.trim().toLowerCase();
        if (terms.includes(name) && /%/.test(following(row, 50))) businesses.add(name);
      }
      const row =
        rows.filter((l) => matches(l.text) && /%/.test(following(l, 50))).at(-1) ??
        rows.find((l) => /gross margin percentage/i.test(l.text));
      tableThrough(header, row);
    }
    const rate = /gross (?:margin|profit) (?:percentage|rate)|gross margin.*?\d+%/i;
    if (businesses.size > 1 && /毛利率|percentage|rate/i.test(question)) {
      for (const business of businesses) {
        explain(narrative(rate, business));
        if (/毛利额|gross profit amount/i.test(question))
          explain(narrative(/gross (?:margin|profit)\b(?! (?:percentage|rate))/i, business));
      }
    } else {
      explain(narrative(/gross (?:margin|profit)/i));
      explain(narrative(rate));
    }
    if (/风险|risk|持续|outlook/i.test(question))
      add(
        choose(
          /gross margins?.*(?:risk|downward pressure|volatility)|(?:risk|volatility).*gross margins?/i,
          (l) => (l.text.length < 500 ? 1 : -1),
        ),
      );
    if (/infrastructure|training|基础设施|训练/i.test(question))
      add(
        choose(
          /infrastructure|\btraining\b/i,
          (l) =>
            matches(l.text) +
            8 * Number(/AI infrastructure/i.test(l.text)) +
            4 * Number(/investments?|allocated|expense|cost/i.test(l.text)),
        ),
      );
  }
  const segment =
    wantsOp && !wantsOther
      ? narrative(/operating (?:income|loss|profit)|income from operations/i)
      : undefined;
  if (segment && matches(segment.text)) {
    const header = choose(/segment operating (?:income|profit|loss)/i, (l) => {
      if (l.start > segment.start || !/in (?:millions|thousands|billions)/i.test(l.text)) return -1;
      return 10 * matches(following(l, 500)) - (segment.start - l.start) / 10000;
    });
    if (header) {
      const row = within(header, 1150)
        .filter((l) => l !== header && matches(l.text) && numerals.test(lines[l.i + 1]?.text ?? ''))
        .sort((a, b) => matches(b.text) - matches(a.text))[0];
      tableThrough(header, row);
    }
    explain(segment);
  }
  if (wantsIncome || (wantsOp && !spans.length)) {
    const header = choose(/statements? of (?:income|operations|earnings)|income statement/i, (l) => {
      const sample = following(l, 1250);
      if (
        !/in (?:millions|thousands|billions)/i.test(sample.slice(0, 190)) ||
        !/income from operations|operating (?:income|profit)|net (?:income|earnings)/i.test(sample)
      )
        return -1;
      return (
        5 *
          Number(
            /^(?:condensed |consolidated |combined )*statements? of (?:income|operations|earnings)$/i.test(
              l.text,
            ),
          ) +
        3 * Number(quarter(sample)) +
        Number(/other income/i.test(sample))
      );
    });
    if (header) {
      const block = within(header, 1450);
      tableThrough(
        header,
        block.find((l) => /^net (?:income|earnings)(?: \(loss\))?$/i.test(l.text)) ??
          block.find((l) => /^other income|^non[- ]operating/i.test(l.text)) ??
          block.find((l) => /^income from operations|^operating income/i.test(l.text)),
      );
    }
    if (wantsOther) explain(narrative(/other income|non[- ]?operating|oi&e/i));
    if (!spans.length) explain(segment);
  }
  return spans;
}

const navigation = /skip to (?:main )?content|sitemap|download center|privacy policy/i;

/** Read only the frozen document. Keep the original scan's citations first,
 * with commercial evidence and allocation language from the same source. */
export function discoveryExcerpts(doc: DiscoveryDocument, question: string, quotes: string[] = []) {
  const result: ReturnType<typeof sourceSpan>[] = [];
  const add = (start: number, end: number) => {
    if (start < 0 || end <= start || result.length >= 3) return;
    if (result.some((s) => s.start < end && s.start + s.text.length > start)) return;
    result.push(sourceSpan(doc, start, end));
  };
  for (const quote of quotes) {
    if (!quote.trim()) continue;
    const start = doc.text.indexOf(quote);
    if (start < 0) continue;
    const before = doc.text.lastIndexOf('\n', start) + 1;
    const after = doc.text.indexOf('\n', start + quote.length);
    const end = after < 0 ? doc.text.length : after;
    if (navigation.test(doc.text.slice(before, end))) continue;
    // An original complete sentence already supplies its own context. Expanding
    // it into an unrelated long paragraph can displace the actual cost rule.
    const complete =
      (before === start || /[.!?。！？]\s*$/.test(doc.text.slice(before, start))) &&
      /[.!?。！？]$/.test(quote);
    if (complete || end - before > 900) add(start, start + quote.length);
    else add(before, end);
    if (result.length === 2) break;
  }
  const terms = new Set(
    (question.toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) ?? []).filter(
      (t) => !/^(?:and|or|the|from|for|with|this|are|has|have|that|company|what|how)$/.test(t),
    ),
  );
  const wantsPricing = /席位|提价|订阅|付费|续费|留存|seat|price|pricing|subscription|renewal/i.test(
    question,
  );
  const wantsCosts = /分摊|分配|利润|成本|基础设施|训练|allocat|margin|cost|infrastructure|training/i.test(
    question,
  );
  let commercial: RegExpExecArray | undefined, costs: RegExpExecArray | undefined;
  let bestCommercial = 0,
    bestCosts = 0;
  for (const row of doc.text.matchAll(/[^\n]+/g)) {
    const line = row[0];
    if (line.length < 25 || line.length > 1000 || navigation.test(line)) continue;
    const words = new Set(line.toLowerCase().match(/[a-z][a-z0-9-]+/g) ?? []);
    const matches = [...terms].filter((t) => words.has(t)).length;
    const pricing =
      wantsPricing &&
      /per (?:user|seat)|\bseats?|subscription|upsell|adoption|retention|renewal|paid|commercial/i.test(line);
    if (matches || pricing || /\bAI\b|artificial intelligence/i.test(line)) {
      const score =
        3 * matches +
        5 * Number(pricing) +
        3 * Number(changes.test(line)) +
        3 * Number(/revenue|sales|paid|retention|renewal|adoption/i.test(line)) +
        3 * Number(/\d%/.test(line));
      if (score > bestCommercial) {
        bestCommercial = score;
        commercial = row;
      }
    }
    if (wantsCosts && /allocat|costs?|expens/i.test(line)) {
      const score =
        matches +
        5 * Number(/allocat/i.test(line)) +
        4 * Number(/infrastructure|training/i.test(line)) +
        3 * Number(/gross margin|basis|methodology/i.test(line));
      if (score > bestCosts) {
        bestCosts = score;
        costs = row;
      }
    }
  }
  if (commercial) add(commercial.index, commercial.index + commercial[0].length);
  if (costs && bestCosts >= 5) add(costs.index, costs.index + costs[0].length);
  return result;
}
