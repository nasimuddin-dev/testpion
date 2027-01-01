import { htmlDocument, type HtmlSection } from './formats.js';

/** What the report reads of a load test's last snapshot (the engine's LoadSnapshot fits). */
export interface LoadReportSnapshot {
  elapsedSec: number;
  requests: number;
  errors: number;
  errorRate: number;
  throughput: number;
  latency: LoadReportLatency;
  statusCodes: Record<string, number>;
  series: Array<{ t: number; rps: number; p95: number; errors: number; vus: number }>;
  perRequest?: Array<{ name: string; requests: number; errors: number; latency: LoadReportLatency; transaction?: true }>;
  scenarios?: Array<{ name: string; share: number; iterations: number; failed: number; requests: number; errors: number; latency: LoadReportLatency }>;
  scenarioOrder?: 'together' | 'sequence';
  server?: { from: string; series: Array<{ name: string; unit: string; points: Array<{ t: number; v: number }> }>; error?: string };
  errorCauses?: Array<{ step?: string; cause: string; count: number }>;
  rateLimited?: string;
  apdex?: { t: number; score: number; satisfied: number; tolerating: number; frustrated: number };
  distribution?: Array<{ upTo: number; count: number }>;
  iteration?: { count: number; failed: number; latency: LoadReportLatency };
  http?: { ttfb: LoadReportLatency; newConnections: number; reused: number };
  stopped?: { reason: string; rule?: string };
}
export interface LoadReportLatency {
  count: number;
  min: number;
  mean: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
}

export interface LoadReportInput {
  title: string;
  snapshot: LoadReportSnapshot;
  /** What was tested ("GET https://…", "collection Shop"), the environment, when it started. */
  target?: string;
  environment?: string;
  startedAt?: string;
  /** Pass/fail rules with what was measured. */
  thresholds?: Array<{ expr: string; actual?: number; passed: boolean; percent?: boolean }>;
  /** The set-up of the test, one row each ("Users", 50). */
  config?: Array<[string, unknown]>;
  generatedAt?: string;
}

const esc = (s: unknown) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (n: number) => (Math.abs(n) >= 100 || Number.isInteger(n) ? Math.round(n).toLocaleString('en-US') : String(Math.round(n * 100) / 100));
const ms = (n: number) => (n >= 10_000 ? `${Math.round(n / 100) / 10} s` : `${num(n)} ms`);
const clock = (sec: number) => (sec >= 60 ? `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}` : `${Math.round(sec)} s`);

/** The word for an APDEX score (the usual bands). */
export function apdexRating(score: number): string {
  return score >= 0.94 ? 'excellent' : score >= 0.85 ? 'good' : score >= 0.7 ? 'fair' : score >= 0.5 ? 'poor' : 'unacceptable';
}

const REPORT_CSS = `<style>:root{--series:#3566c9}@media (prefers-color-scheme: dark){:root{--series:#7da2f2}}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin:0 0 8px}.tile{border:1px solid var(--line);border-radius:8px;padding:10px 12px}
.tile b{display:block;font-size:20px;font-weight:600;font-variant-numeric:tabular-nums}.tile span{color:var(--muted);font-size:12px}.tile i{font-style:normal;color:var(--muted);font-size:12px;display:block}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:12px}.charts.one{grid-template-columns:minmax(0,640px);margin:0 0 8px}.chart{border:1px solid var(--line);border-radius:8px;padding:10px 12px 6px;min-width:0}
.chart h3{font-size:13px;font-weight:500;margin:0 0 4px}.chart h3 small{color:var(--muted);font-weight:400}.chart svg{display:block;width:100%;height:auto}
.grid{stroke:var(--line);stroke-width:1}.tick{fill:var(--muted);font-size:10px}.line{fill:none;stroke:var(--series);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.bar{fill:var(--series)}.errbar{fill:var(--bad)}.hit{fill:transparent}.hit:hover{fill:var(--stripe);stroke:var(--line)}
.verdict{display:inline-block;border:1px solid currentColor;border-radius:999px;padding:1px 10px;font-size:12px;font-weight:600;margin:0 0 12px}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}@media (max-width:480px){.charts{grid-template-columns:1fr}}</style>`;

/** A round number at or above `v` for the top of an axis: 1, 2, 2.5, 5 × a power of ten. */
function niceTop(v: number): number {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

type Point = { t: number; from: number; v: number };

/** At most `max` points: neighbours joined with `join` (the chart is about 500 px wide; more points only blur it). */
function buckets(series: LoadReportSnapshot['series'], pick: (p: LoadReportSnapshot['series'][number]) => number, join: 'mean' | 'max' | 'sum', max = 240): Point[] {
  const size = Math.max(1, Math.ceil(series.length / max));
  const out: Point[] = [];
  for (let i = 0; i < series.length; i += size) {
    const part = series.slice(i, i + size);
    const values = part.map(pick);
    const v = join === 'max' ? Math.max(...values) : values.reduce((a, b) => a + b, 0) / (join === 'mean' ? values.length : 1);
    out.push({ t: part[part.length - 1]!.t, from: i ? series[i - 1]!.t : 0, v });
  }
  return out;
}

const W = 560;
const H = 150;
const L = 46;
const R = 8;
const T = 8;
const B = 20;

/** One measure over time: a line (or bars), one axis, a hover target per point that names its time and value. */
function timeChart(title: string, unit: string, points: Point[], o: { bars?: boolean; step?: boolean; value?: (v: number) => string } = {}): string {
  if (!points.length) return '';
  const say = o.value ?? num;
  const end = points[points.length - 1]!.t || 1;
  const top = niceTop(Math.max(...points.map((p) => p.v)));
  const x = (t: number) => L + (t / end) * (W - L - R);
  const y = (v: number) => T + (1 - v / top) * (H - T - B);
  const f = (n: number) => Math.round(n * 10) / 10;
  const grid = [0, 0.5, 1].map((g) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${f(y(top * g))}" y2="${f(y(top * g))}"/><text class="tick" x="${L - 6}" y="${f(y(top * g)) + 3}" text-anchor="end">${esc(say(top * g))}</text>`).join('');
  const xTicks = [0, 0.5, 1].map((g) => `<text class="tick" x="${f(x(end * g))}" y="${H - 5}" text-anchor="${g === 0 ? 'start' : g === 1 ? 'end' : 'middle'}">${esc(clock(end * g))}</text>`).join('');
  let marks: string;
  if (o.bars) marks = points.filter((p) => p.v > 0).map((p) => `<rect class="errbar" x="${f(x(p.from) + 0.5)}" width="${f(Math.max(1, x(p.t) - x(p.from) - 1))}" y="${f(y(p.v))}" height="${f(Math.max(1, y(0) - y(p.v)))}"/>`).join('');
  else {
    let d = '';
    points.forEach((p, i) => {
      const px = f(x((p.from + p.t) / 2));
      const py = f(y(p.v));
      d += i === 0 ? `M${px} ${py}` : o.step ? `H${px}V${py}` : `L${px} ${py}`;
    });
    marks = `<path class="line" d="${d}"/>`;
  }
  const hits = points.map((p) => `<rect class="hit" x="${f(x(p.from))}" width="${f(Math.max(1, x(p.t) - x(p.from)))}" y="${T}" height="${H - T - B}"><title>${esc(`${clock(p.t)}: ${say(p.v)} ${unit}`)}</title></rect>`).join('');
  return `<div class="chart"><h3>${esc(title)} <small>${esc(unit)}</small></h3><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${title} over time, ${unit}`)}">${grid}${xTicks}${marks}${hits}</svg></div>`;
}

/** How many requests took up to each time: a bar for each range. */
function distributionChart(rows: NonNullable<LoadReportSnapshot['distribution']>, total: number): string {
  if (!rows.length) return '';
  const top = niceTop(Math.max(...rows.map((r) => r.count)));
  const slot = (W - L - R) / rows.length;
  const y = (v: number) => T + (1 - v / top) * (H - T - B);
  const f = (n: number) => Math.round(n * 10) / 10;
  const grid = [0, 0.5, 1].map((g) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${f(y(top * g))}" y2="${f(y(top * g))}"/><text class="tick" x="${L - 6}" y="${f(y(top * g)) + 3}" text-anchor="end">${esc(num(top * g))}</text>`).join('');
  const every = Math.ceil(rows.length / 8);
  const bars = rows
    .map((r, i) => {
      const from = i ? rows[i - 1]!.upTo : 0;
      const x0 = L + i * slot;
      const share = total ? Math.round((r.count / total) * 1000) / 10 : 0;
      const bar = r.count ? `<rect class="bar" rx="2" x="${f(x0 + 1)}" width="${f(Math.max(1, slot - 2))}" y="${f(y(r.count))}" height="${f(Math.max(1, y(0) - y(r.count)))}"/>` : '';
      const tick = i % every === 0 || i === rows.length - 1 ? `<text class="tick" x="${f(x0 + slot)}" y="${H - 5}" text-anchor="end">${esc(ms(r.upTo))}</text>` : '';
      return `${bar}${tick}<rect class="hit" x="${f(x0)}" width="${f(slot)}" y="${T}" height="${H - T - B}"><title>${esc(`${ms(from)} to ${ms(r.upTo)}: ${num(r.count)} requests (${share}%)`)}</title></rect>`;
    })
    .join('');
  return `<div class="chart"><h3>Response time distribution <small>requests up to each time</small></h3><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Response time distribution">${grid}${bars}</svg></div>`;
}

const tile = (label: string, value: string, note = '') => `<div class="tile"><span>${esc(label)}</span><b>${esc(value)}</b>${note ? `<i>${esc(note)}</i>` : ''}</div>`;

function numbersTable(columns: string[], rows: Array<Array<string | number>>): string {
  const cell = (tag: string, v: string | number, i: number) => `<${tag}${i ? ' class="n"' : ''}>${esc(typeof v === 'number' ? num(v) : v)}</${tag}>`;
  return `<table><thead><tr>${columns.map((c, i) => cell('th', c, i)).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((v, i) => cell('td', v, i)).join('')}</tr>`).join('')}</tbody></table>`;
}

/**
 * The report of a finished load test: one self-contained page (inline styles and SVG, no scripts, no network) with the
 * verdict, the headline numbers and APDEX, throughput / response time / errors / users over time, the response time
 * distribution, a row per request, the errors by cause and the status codes. Light and dark; every value escaped.
 */
export function loadReportHtml(r: LoadReportInput): string {
  const s = r.snapshot;
  const sections: HtmlSection[] = [];
  const verdict = r.thresholds?.length ? (r.thresholds.every((t) => t.passed) ? 'passed' : 'failed') : undefined;
  const tiles = [
    tile('Requests', num(s.requests), `in ${clock(s.elapsedSec)}`),
    tile('Throughput', `${num(s.throughput)}/s`),
    tile('Errors', `${Math.round(s.errorRate * 10000) / 100}%`, `${num(s.errors)} of ${num(s.requests)}`),
    tile('Response time (p95)', ms(s.latency.p95), `median ${ms(s.latency.p50)}, p99 ${ms(s.latency.p99)}`),
    ...(s.apdex ? [tile('APDEX', s.apdex.score.toFixed(2), `${apdexRating(s.apdex.score)}, satisfied within ${ms(s.apdex.t)}`)] : []),
    ...(s.iteration ? [tile('Runs of the flow', num(s.iteration.count), `${num(s.iteration.failed)} failed, p95 ${ms(s.iteration.latency.p95)}`)] : []),
  ];
  const stopped = s.stopped ? `<p class="sub">Ended early: ${esc(s.stopped.rule ?? s.stopped.reason)}</p>` : '';
  sections.push({ html: `${REPORT_CSS}${verdict ? `<div class="verdict ${verdict === 'passed' ? 'ok' : 'bad'}">${verdict === 'passed' ? '✓ Passed' : '✗ Failed'}</div>` : ''}${stopped}<div class="tiles">${tiles.join('')}</div>${s.rateLimited ? `<p class="sub">${esc(s.rateLimited)}</p>` : ''}` });
  if (r.thresholds?.length)
    sections.push({ title: 'Pass if', html: `<table><thead><tr><th>Rule</th><th class="n">Measured</th><th>Result</th></tr></thead><tbody>${r.thresholds.map((t) => `<tr><td>${esc(t.expr)}</td><td class="n">${t.actual === undefined ? 'not measured' : esc(`${num(t.actual)}${t.percent ? '%' : ''}`)}</td><td class="${t.passed ? 'ok' : 'bad'}">${t.passed ? '✓ held' : '✗ lost'}</td></tr>`).join('')}</tbody></table>` });
  if (s.series.length > 1) {
    const charts = [
      timeChart('Throughput', 'requests a second', buckets(s.series, (p) => p.rps, 'mean')),
      timeChart('Response time (p95)', 'ms', buckets(s.series, (p) => p.p95, 'max')),
      s.errors ? timeChart('Errors', 'failed requests', buckets(s.series, (p) => p.errors, 'sum'), { bars: true }) : '',
      timeChart('Users', 'at work', buckets(s.series, (p) => p.vus, 'max'), { step: true }),
    ];
    sections.push({ title: 'Over time', html: `<div class="charts">${charts.join('')}</div>` });
  }
  const pct = (l: LoadReportLatency) => [l.min, l.mean, l.p50, l.p90, l.p95, l.p99, l.max];
  const pctCols = ['Fastest', 'Mean', 'Median', 'p90', 'p95', 'p99', 'Slowest'];
  let times = numbersTable(['', ...pctCols.map((c) => `${c} (ms)`)], [['Every request', ...pct(s.latency)], ...(s.http?.ttfb.count ? [['Server (first byte)', ...pct(s.http.ttfb)] as Array<string | number>] : [])]);
  if (s.apdex) times += `<p class="sub">APDEX ${s.apdex.score.toFixed(2)} (${apdexRating(s.apdex.score)}): ${num(s.apdex.satisfied)} satisfied (within ${ms(s.apdex.t)}), ${num(s.apdex.tolerating)} tolerated (within ${ms(s.apdex.t * 4)}), ${num(s.apdex.frustrated)} slower or failed.</p>`;
  sections.push({ title: 'Response times', html: `${s.distribution?.length ? `<div class="charts one">${distributionChart(s.distribution, s.requests)}</div>` : ''}${times}` });
  const drawn = (s.server?.series ?? []).filter((m) => m.points.length > 1);
  if (s.server && drawn.length)
    sections.push({
      title: 'The server',
      html: `<p class="sub">Read from ${esc(s.server.from)} while the test ran, on the test's time axis.</p><div class="charts">${drawn.map((m) => timeChart(m.name, m.unit, m.points.map((p, i) => ({ t: p.t, from: i ? m.points[i - 1]!.t : 0, v: p.v })))).join('')}</div>`,
    });
  if (s.scenarios?.length)
    sections.push({
      title: s.scenarioOrder === 'sequence' ? 'Per scenario (one after the other)' : 'Per scenario',
      html: numbersTable(
        ['Scenario', s.scenarioOrder === 'sequence' ? 'Share of the time' : 'Share of the users', 'Runs', 'Failed', 'Requests', 'Errors', 'Run median (ms)', 'Run p95 (ms)'],
        s.scenarios.map((p) => [p.name, `${Math.round(p.share * 100)}%`, p.iterations, p.failed, p.requests, p.errors, p.latency.p50, p.latency.p95]),
      ),
    });
  if (s.perRequest?.length)
    sections.push({
      title: s.iteration ? 'Per step' : 'Per request',
      html: numbersTable(
        [s.iteration ? 'Step' : 'Request', 'Requests', 'Errors', 'Errors %', ...pctCols.map((c) => `${c} (ms)`)],
        s.perRequest.map((p) => [p.transaction ? `${p.name} (transaction)` : p.name, p.requests, p.errors, p.requests ? `${Math.round((p.errors / p.requests) * 10000) / 100}%` : '0%', ...pct(p.latency)]),
      ),
    });
  if (s.errorCauses?.length) sections.push({ title: 'Errors by cause', html: numbersTable(['Cause', 'Step', 'Count'], s.errorCauses.map((e) => [e.cause, e.step ?? '', e.count])).replace(/<(t[hd]) class="n">([^<]*)<\/t[hd]>(?=<t[hd] class="n">)/g, '<$1>$2</$1>') });
  const codes = Object.entries(s.statusCodes).sort((a, b) => b[1] - a[1]);
  if (codes.length) sections.push({ title: 'Status codes', html: numbersTable(['Status', 'Count', 'Share'], codes.map(([code, n]) => [code, n, `${s.requests ? Math.round((n / s.requests) * 1000) / 10 : 0}%`])) });
  const about: Array<[string, unknown]> = [...(r.target ? [['Target', r.target] as [string, unknown]] : []), ...(r.environment ? [['Environment', r.environment] as [string, unknown]] : []), ...(r.startedAt ? [['Started', r.startedAt] as [string, unknown]] : []), ...(r.config ?? [])].filter(([, v]) => v !== undefined && v !== '');
  if (about.length) sections.push({ title: 'The test', table: { columns: ['Setting', 'Value'], rows: about.map(([k, v]) => [k, typeof v === 'string' ? v : String(v)]) } });
  return htmlDocument(r.title, sections, { subtitle: [r.target, r.environment ? `environment ${r.environment}` : ''].filter(Boolean).join(' · ') || undefined, generatedAt: r.generatedAt });
}
