import { ApsError } from '../../errors.js';
import { createEngineContext } from '../../engine.js';
import { withEngine } from './server-kit.js';
import { McpSession } from '../../protocols/mcp/client.js';
import { commandLine, isCommandTrusted } from '../../storage/trust.js';
import { aiTools } from './ai-tools.js';
import { generateTestsWithAi } from './ai-spec-tools.js';
import { arazzoTools } from './arazzo-tools.js';
import { importTools } from './import-tools.js';
import { exportConvertTools } from './export-convert-tools.js';
import { datasetTools } from './dataset-tools.js';
import { debuggerTools } from './debugger-tools.js';
import { deployTools } from './deploy-tools.js';
import { evalAgentTools } from './eval-agent-tools.js';
import { evalQualityTools } from './eval-quality-tools.js';
import { evalReportTools } from './eval-report-tools.js';
import { flowGraphTools } from './flow-graph-tools.js';
import { gitTools } from './git-tools.js';
import { historyTools } from './history-tools.js';
import { kindTools } from './kind-tools.js';
import { mockTools } from './mock-tools.js';
import { openApiTools } from './openapi-tools.js';
import { ragTools } from './rag-tools.js';
import { ragEvalTools } from './rag-eval-tools.js';
import { ragMetricTools } from './rag-metric-tools.js';
import { ragProbeTools } from './rag-probe-tools.js';
import { ragR4Tools } from './rag-r4-tools.js';
import { recordingTools } from './recording-tools.js';
import { refTools } from './ref-tools.js';
import { scaleTools } from './scale-tools.js';
import type { Tool } from '../tool.js';
import { workspaceEditTools } from './workspace-edit-tools.js';
import type { ModuleToolDeps } from './deps.js';
export type { ModuleToolDeps } from './deps.js';
import { bundleTools } from './bundle-tools.js';
import { itemTools } from './item-tools.js';
import { outputTools } from './output-tools.js';
import { gitItemTools } from './git-item-tools.js';
import { gitOpsTools } from './git-ops-tools.js';
import { gitSetupTools } from './git-setup-tools.js';
import { searchAskTools } from './search-ask-tools.js';
import { settingsTools } from './settings-tools.js';
import { authTools } from './auth-tools.js';
import { mcpTokenStore } from '../../protocols/mcp/oauth.js';
import { commentTools } from './comment-tools.js';

/**
 * The tools of every module, in the server's order (testpion-mcp.ts adds its own inline tools before them, then the
 * flows' tools): a new tool goes into the module of its subject, or a new module listed here, with its name added to
 * the pinned list in tests/integration/workspace-run.test.ts. The file that composes the server stops growing per tool.
 */
export function moduleTools(d: ModuleToolDeps): Tool[] {
  const { store, secrets, settings, redactor, findCollection, findRequest, checkEnvironment } = d;
  const tools: Tool[] = [
    ...historyTools({ store, secrets, redactor, findCollection, findRequest }),
    ...refTools({ store }),
    ...kindTools({ store }),
    ...itemTools({ store }),
    ...settingsTools(),
    ...authTools({ store, secrets, settings }),
    ...outputTools({ store, redactor }),
    ...bundleTools({ store }),
    ...commentTools({ store, readOnly: d.readOnly }),
    ...searchAskTools({ store, secrets, settings }),
    ...mockTools({ store, onClose: d.onClose }),
    ...datasetTools({ store }),
    ...arazzoTools({ store }),
    ...importTools({ store }),
    ...exportConvertTools({ store }),
    ...gitTools({ store, findCollection, redactor }),
    ...gitItemTools({ store }),
    ...gitOpsTools({ store, redactor }),
    ...gitSetupTools({ store, redactor }),
    ...openApiTools({ store, readSpecRef: d.readSpec, context: (environment) => createEngineContext({ store, secrets, settings, environment }) }),
    ...debuggerTools({ redactor, store, session: d.captured, readOnly: d.readOnly, secrets, onClose: d.onClose }),
    ...recordingTools({ store, redactor, secrets, session: d.captured }),
    ...flowGraphTools({ store }),
    ...scaleTools({ store, secrets, settings, redactor, checkEnvironment, readOnly: d.readOnly }),
    ...deployTools({ store }),
    ...evalAgentTools({ store }),
    ...evalQualityTools({ store, secrets, settings, checkEnvironment, recordedRun: d.recordedRun }),
    ...evalReportTools({ store, secrets, settings }),
    ...ragTools({ store, secrets, settings, checkEnvironment }),
    ...ragEvalTools({ store, secrets, settings, checkEnvironment }),
    ...ragMetricTools({ store, secrets, settings, checkEnvironment }),
    ...ragProbeTools({ store }),
    ...ragR4Tools({ store, secrets, settings, checkEnvironment }),
    ...aiTools({ store, secrets, settings, checkEnvironment }),
    ...workspaceEditTools({
      store,
      redactor,
      collections: d.collections,
      findCollection,
      findRequest,
      withContext: (fn) => withEngine({ store, secrets, settings }, {}, fn),
      // the workspace's MCP servers, with the environment's variables; a stdio server only when the user allowed its command
      mcpSession: async (ref) => {
        const ctx = createEngineContext({ store, secrets, settings });
        const r = ref.toLowerCase();
        const saved = ctx.services.mcpServers.find((x) => x.id.toLowerCase() === r) ?? ctx.services.mcpServers.find((x) => x.name.toLowerCase() === r);
        if (!saved) {
          await ctx.dispose();
          throw new ApsError('ConfigurationError', `No MCP server "${ref}" in the workspace. Available: ${ctx.services.mcpServers.map((x) => x.name).join(', ') || 'none'}`);
        }
        const cfg = ctx.services.vars.resolveDeep(saved); // its {{variables}} filled in: the command that is checked is the one that runs
        if (cfg.transport === 'stdio' && !isCommandTrusted(store, cfg.command, cfg.args ?? [])) {
          await ctx.dispose();
          throw new ApsError('ConfigurationError', `"${cfg.name}" is a program (${commandLine(cfg.command, cfg.args ?? [])}) the user has not allowed to run from here`, {
            suggestions: ['Ask the user to open the server in TestPion (MCP view), press Connect and choose "Always for this workspace"; then try again.'],
          });
        }
        const session = new McpSession(cfg, ctx.redactor, { cookieJar: ctx.services.cookieJar, tokens: mcpTokenStore(secrets, store) });
        await session.connect(30_000);
        const close = session.close.bind(session);
        session.close = async () => {
          await close();
          await ctx.dispose();
        };
        return session;
      },
    }),
  ];
  return generateTestsWithAi(tools);
}
