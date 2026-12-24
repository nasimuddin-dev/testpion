import { checkCertificate } from '../../net/certificate-check.js';
import { ciConfig, type CiConfigOptions } from '../../runner/ci-config.js';
import { ciTargetOfRun, finishedRun } from '../../runner/result-source.js';
import { listCertificates, recordCertificate } from '../../storage/certificates.js';
import { trustSummary } from '../../storage/trust.js';
import { reviewTrust } from '../../storage/trust-review.js';
import { llmUsage } from '../../storage/llm-usage.js';
import { mcpToolUsage } from '../../storage/mcp-usage.js';
import { str } from '../tool.js';
import type { Tool } from '../tool.js';
import type { ModuleToolDeps } from './deps.js';

/** CI configuration, certificates and usage of the LLM and MCP tools. */
export function opsTools(d: ModuleToolDeps): Tool[] {
  const { store } = d;
  return [
    {
      name: 'ci_config',
      description:
        "A CI pipeline file that runs this workspace's tests on every push: GitHub Actions, GitLab CI, Azure Pipelines or Jenkins. Give one of suite, collection (+ folders) or tests; for integration tests also `start` (starts the system under test) and `waitFor` (its health URL). Returns { path, content, secrets, command }: write content to path in the repository and create the listed CI secrets (values are never included).",
      inputSchema: {
        type: 'object',
        properties: {
          provider: { type: 'string', enum: ['github', 'gitlab', 'azure', 'jenkins', 'bitbucket', 'circleci'] },
          suite: str('Suite name (tests/<name>.suite.yaml)'),
          collection: str('Collection name or id'),
          folders: { type: 'array', items: { type: 'string' }, description: 'With collection: folder or request names' },
          tests: { type: 'array', items: { type: 'string' }, description: 'Test files or folders under tests/' },
          data: str("One flow file (tests: [file]): run it once per row of this dataset ('' for the file's own data:)"),
          envMatrix: { type: 'array', items: { type: 'string' }, description: 'One flow file: run and compare it in these environments' },
          allowProduction: { type: 'boolean', description: 'Allow data-changing requests to a production environment' },
          trustScripts: { type: 'boolean', description: 'Scripts may read secrets and call other hosts (--trust-scripts; only for a trusted workspace)' },
          timelineHtml: { type: 'boolean', description: 'One flow file: keep the run as an HTML timeline (test-results/timeline.html)' },
          evaluation: str('Instead of tests: a saved prompt evaluation (`testpion eval run NAME --baseline last-good --fail-on-regression`); the model key is a CI secret'),
          loadTest: str('Instead of tests: a saved load test'),
          allowRemote: { type: 'boolean', description: 'With loadTest: the target may be another host' },
          ragEvaluation: str('Instead of tests: a saved RAG evaluation (`testpion rag run`); the judge key is a CI secret'),
          ragPreset: str('With ragEvaluation: a metric preset (rag_metrics lists them)'),
          ragJudge: str('With ragEvaluation: the judge as provider/model'),
          ragMin: { type: 'array', items: { type: 'string' }, description: 'With ragEvaluation: gates "metric=value", e.g. ["faithfulness=0.8"]; a failed gate fails the pipeline' },
          ragBaseline: str('With ragEvaluation: a run id to compare with'),
          ragMaxCost: { type: 'number', description: 'With ragEvaluation: the most judging may cost (USD)' },
          ragCompat: str('With ragEvaluation: ragas reads the Ragas metric names with Ragas options'),
          ragRepeatTarget: { type: 'number', description: 'With ragEvaluation: calls per question (2 to 10)' },
          ragNightly: { type: 'string', description: 'With ragEvaluation: a nightly job on this UTC cron, not every push' },
          ragSample: { type: 'number', description: 'With ragNightly: score this many questions per night (a different set daily)' },
          ragRegression: { type: 'boolean', description: 'With ragNightly: fail when a metric dropped since the night before' },
          ragMaxDrop: { type: 'number', description: 'With ragRegression: the smallest drop that fails (default 0.05)' },
          ragComment: { type: 'boolean', description: 'With ragEvaluation on GitHub: post the metrics table as a pull-request comment' },
          environment: str('Environment name'),
          workspaceDir: str('The workspace folder relative to the repository root (default ".")'),
          openapi: str('OpenAPI document in the repository: pull requests fail on breaking changes against the target branch'),
          start: str('Integration tests: the command that starts the system under test (e.g. "npm start")'),
          waitFor: str('With start: a URL polled until it answers (the health check)'),
          waitSeconds: { type: 'number', description: 'How long to wait for it (default 90)' },
          runId: str('Instead of suite / collection / tests: a finished run (id or "last"): the pipeline runs what it ran'),
        },
        required: ['provider'],
      },
      run: (a) => {
        if (!a.runId) return ciConfig(store, a as unknown as CiConfigOptions);
        const { target, environment, note } = ciTargetOfRun(store, finishedRun(store, String(a.runId)));
        const { runId: _run, ...rest } = a;
        return { ...ciConfig(store, { ...(rest as unknown as CiConfigOptions), ...target, environment: a.environment ? String(a.environment) : environment }), ...(note ? { note } : {}) };
      },
    },
    {
      name: 'list_certificates',
      description: 'TLS certificates of the HTTPS hosts this workspace has called (app, test runs, monitors, agents), soonest to expire first: host, subject, issuer, valid until, days left, last seen.',
      inputSchema: { type: 'object', properties: { withinDays: { type: 'number', description: 'Only those that expire within this many days' } } },
      run: (a) => listCertificates(store).filter((c) => a.withinDays === undefined || (c.daysLeft !== undefined && c.daysLeft <= Number(a.withinDays))),
    },
    {
      name: 'trust_status',
      description: "What the user allowed this workspace on this computer: the programs it may start, the hosts its scripts may send to, whether its scripts may read secrets; `asks`: what its files ask for, with `waiting` not allowed yet. Read-only: an agent cannot allow anything; the user does that in the app (Settings ▸ Privacy & Security) or with `testpion trust`.",
      inputSchema: { type: 'object', properties: {} },
      run: async () => ({ ...trustSummary(store), asks: await reviewTrust(store) }),
    },
    {
      name: 'llm_usage',
      description: 'What the prompts run in the TestPion AI Lab used, per provider and model, most tokens first: prompts run, input and output tokens, estimated cost, median time and time to first token, last used.',
      inputSchema: { type: 'object', properties: {} },
      run: () => llmUsage(store),
    },
    {
      name: 'mcp_tool_usage',
      description: "How the tools of the workspace's MCP servers have been called from the TestPion app, most called first: server, tool, calls, failed (isError or no result), median and p95 time, last used. Use it to see which tools are used, slow or failing.",
      inputSchema: { type: 'object', properties: { server: str('Only this MCP server (name or id)') } },
      run: (a) => {
        const all = mcpToolUsage(store);
        if (!a.server) return all;
        const q = String(a.server).toLowerCase();
        return all.filter((u) => u.serverId === a.server || u.server.toLowerCase() === q);
      },
    },
    {
      name: 'check_certificate',
      description: "Connect to a host (host, host:port or https URL) and read its TLS certificate now: subject, issuer, valid until, days left, whether this machine trusts it (and why not), TLS protocol. The result is also recorded for list_certificates.",
      inputSchema: { type: 'object', properties: { target: str('host, host:port or https URL') }, required: ['target'] },
      run: async (a) => {
        const c = await checkCertificate(String(a.target));
        recordCertificate(store, `https://${c.host}:${c.port}/`, c);
        return c;
      },
    },
  ];
}
