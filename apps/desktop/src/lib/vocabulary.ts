import { DEFAULT_FOLDER } from '@testpion/shared';

/**
 * WF-13: one word for one action, in every menu, toolbar and palette. Menus use these, and a unit test keeps the
 * retired variants out of the window's code. Node menus (every tree and list row) are built by lib/node-menu.ts from
 * these labels only.
 */
export const LABEL = {
  /** The one dialog of what a workspace reads from another workspace's folder (environments, API definitions), from every section that has some. */
  sharedFromWorkspace: 'Shared from another workspace…',
  /** Trust what came with a pull or a clone (a monitor's schedule, Debugger rules, a secret reference) on this computer. */
  allowHere: 'Allow on this computer',
  /** The one name of the reverse proxy that captures the traffic of one API (menus, the palette, the dialog's title is the same without the …). */
  captureReverseProxy: 'Capture traffic for one API…',
  /** A browser window whose clicks and typing become a flow (the command palette, the Tests view's New menu, the flow designer). */
  recordBrowser: 'Record in a browser…',
  /** The Debugger's one way to start: the proxy, the system proxy and HTTPS in one click. */
  captureAll: 'Capture all traffic',
  /** A new AI prompt in the Playground (AI Lab); an AI test file of the Tests view only. */
  newAiPrompt: 'New AI prompt (Playground)',
  /** Open an item where it lives. */
  open: 'Open',
  openNewTab: 'Open in new tab',
  /** A captured exchange or a History entry as an editable request. */
  openAsRequest: 'Open as request',
  /** Show an item's row in the Collections explorer without opening it. */
  revealInSidebar: 'Reveal in sidebar',
  /** Show an item's file in the system's file manager. */
  revealFile: 'Reveal file',
  run: 'Run',
  runAgain: 'Run again',
  rerunFailed: 'Rerun failed',
  runCollection: 'Run collection',
  runFolder: 'Run folder',
  /** A run, a collection or test files as a CI pipeline (the Run in CI dialog). */
  runInCi: 'Run in CI…',
  /** The `testpion` command that does the same from a terminal. */
  copyCliCommand: 'Copy CLI command',
  /** One flow run in each environment picked, compared step by step (an environment matrix). */
  runInEnvironments: 'Run in several environments…',
  monitor: 'Monitor on a schedule…',
  generateFlow: 'Generate integration flow with AI…',
  describeWithAi: 'Describe with AI',
  generateWithAi: 'Generate with AI',
  generateSecurityTests: 'Generate security tests with AI…',
  checkTraffic: 'Check traffic against this spec with AI…',
  suggestChecks: 'Suggest checks with AI…',
  whyFlaky: 'Why is this flaky?',
  askAi: 'Ask AI',
  askAiAbout: 'Ask AI about this…',
  /** The submenu of a node's AI items (a node with one AI item shows it flat). */
  aiActions: 'AI',
  writeScriptAi: 'Write a script with AI…',
  fixScriptAi: 'Fix this script with AI…',
  explainScriptAi: 'Explain this script with AI',
  saveAsTest: 'Save as test…',
  createTestFileFromCollection: 'Create test file from collection…',
  createTestFileFromFolder: 'Create test file from folder…',
  /** Asks for the folder's name (the ellipsis says so, as every item that opens a dialog). */
  newFolder: 'New folder…',
  /** The built-in folder of every list: where the items that have no folder are shown (lib/folders.ts). */
  defaultFolder: DEFAULT_FOLDER,
  /** The submenu of the other request kinds a collection can hold. */
  newRequest: 'New request',
  import: 'Import…',
  expandAll: 'Expand all',
  collapseAll: 'Collapse all',
  copyLink: 'Copy link',
  /** The submenu of a request's code forms (cURL, PowerShell, fetch …). */
  copyAs: 'Copy as',
  copyPath: 'Copy path',
  copyGrpcurl: 'Copy as grpcurl',
  copyUrl: 'Copy URL',
  export: 'Export…',
  /** Import… on a collection or a folder: a bundle's requests are added under it. */
  importHere: 'Import here…',
  /** The Export submenu (its items open the export dialog or say what they export). */
  exportSubmenu: 'Export',
  /** Export ▸ the scripts rewritten to Postman's pm.* (TestPion writes tp.*; pm.* only for Postman). */
  forPostman: 'For Postman (pm.*)…',
  /** Export ▸ a TestPion bundle of the collection with the environments, API definitions, datasets, MCP servers and tests it uses. */
  exportWithUses: 'Export with everything it uses…',
  convertScriptsTp: 'Convert scripts to tp.*',
  settings: 'Settings…',
  historyInGit: 'History in git…',
  /** The versions of an item this computer kept before each save (no git needed). */
  earlierSaves: 'Earlier saves…',
  gitMenu: 'Git',
  stageInGit: 'Stage changes',
  discardInGit: 'Discard changes…',
  rename: 'Rename',
  renameFolder: 'Rename folder',
  duplicate: 'Duplicate',
  /** Move to another folder or collection (a dialog); "Move to folder" is the submenu of a list's folders. */
  moveTo: 'Move to…',
  moveToFolder: 'Move to folder',
  moveToCollection: 'Move to collection',
  addFavorite: 'Add to favorites',
  removeFavorite: 'Remove from favorites',
  // the actions of one kind (packages/shared/src/node-menu.ts, KIND_ACTIONS)
  editFolder: 'Edit folder (scripts, variables, auth)',
  collectionSettings: 'Settings, runner & docs',
  connect: 'Connect',
  disconnect: 'Disconnect',
  copyMcpConfig: 'Copy MCP config',
  openApiDefinitions: 'Open API definitions',
  lint: 'Lint',
  apiCoverage: 'API coverage',
  compareVersions: 'Compare versions',
  generateTests: 'Generate tests…',
  generateFlows: 'Generate integration flows…',
  generateSpecTests: 'Generate tests from this spec…',
  newApiDefinition: 'New API definition',
  tidyImport: 'Tidy with AI…',
  fixImportLeftovers: 'Fix what the import left…',
  preview: 'Preview',
  runWithDataset: 'Run a collection with it',
  useInTest: 'Use in a test',
  generateData: 'Generate test data…',
  edit: 'Edit',
  runNow: 'Run now',
  pause: 'Pause',
  resume: 'Resume',
  runWithData: 'Run with data…',
  exposeMcp: 'Expose as MCP tool…',
  exportArazzo: 'Export as Arazzo…',
  exportReport: 'Export report…',
  reproBundle: 'Repro bundle…',
  createIssue: 'Create issue…',
  copyRunId: 'Copy run id',
  triageWithAi: 'Explain and fix failures with AI…',
  openRequest: 'Open request',
  openTrace: 'Open trace',
  openRun: 'Open run',
  makeActive: 'Make active',
  moveUp: 'Move up',
  moveDown: 'Move down',
  recentlyDeleted: 'Recently deleted…',
  usesAndUsedBy: 'Uses and used by…',
  /** Deleting puts the item in Recently deleted (or asks first where nothing can bring it back). */
  delete: 'Delete…',
  deleteFolder: 'Delete folder…',
  // every tab strip's menu (DocTabStrip, plus what EditorTabs adds)
  keepOpen: 'Keep open',
  closeTab: 'Close tab',
  closeOtherTabs: 'Close other tabs',
  closeTabsToRight: 'Close tabs to the right',
  closeAllTabs: 'Close all tabs',
  reopenClosedTab: 'Reopen closed tab',
  pinTab: 'Pin tab',
  unpinTab: 'Unpin tab',
  duplicateTab: 'Duplicate tab',
  // the down arrow of every output (OutputDownload)
  includeSecrets: 'Include secrets…',
  fromProductionEnvironment: 'From the production environment',
  chooseDownloadFormat: 'Choose a download format',
} as const;

/** Words that were used for the same actions and are not anymore (the unit test fails on them). */
export const RETIRED_LABELS = [
  'Open in tab',
  'Edit & Submit',
  'Save as test file…',
  'View trace',
  'Re-run failed',
  'Run this in CI…',
  'Run in environments…',
  'Remove server…',
  'Move to',
  'Delete folder',
  'Convert scripts to pm.*',
  // the Debugger starts with one button (2026-10-27 review)
  'Start capturing',
  'Start the proxy',
  'Only tunnels',
  'Decrypt HTTPS',
];

/**
 * The groups of every node menu, in this order everywhere (lib/node-menu.ts enforces it): create · open · tree (Expand
 * all, Collapse all) · run · share · tools · git · edit · danger. Declared once, in @testpion/shared (the CLI and MCP
 * print the same shapes).
 */
export { MENU_GROUPS, type MenuGroup } from '@testpion/shared';

/**
 * Words explained once, in plain language, where a screen needs them. A screen shows the sentence; it does not make up its
 * own (and tests/unit/vocabulary.test.ts keeps the jargon of the tools underneath out of what a person reads).
 */
/** The Changes list's "stage". */
export const STAGE_HINT = 'Stage means choose what the next commit includes. If you stage nothing, the commit takes every change.';
/** The Set aside section's "stash". */
export const SET_ASIDE_HINT = 'Set aside puts your uncommitted changes away under a name, so the workspace is back at the last commit; bring them back later.';
/** The one definition of a bundle (the Export and Import dialogs show it). */
export const BUNDLE_HINT = 'A bundle is one file that holds several items (requests, environments, tests …) so you can move them to another workspace.';
/** File ▸ Export and File ▸ Import: the whole workspace as a bundle, and the older whole-workspace file that stays reachable. */
export const MENU_TEXT = {
  exportBundle: 'Workspace as a Bundle…',
  exportLegacy: 'Workspace (older format)…',
  importBundle: 'Import a Bundle…',
  import: 'Import…',
} as const;

/**
 * Words of the tools underneath that a person using TestPion should not have to know. The unit test fails when one of them
 * is in a string a screen shows (menus, buttons, hints, dialogs): each is said in the words of what it does.
 */
export const JARGON = ['textconv', 'serializer', 'preferStable', 'stable format', 'pre-commit hook', 'tracked files', 'merge and diff drivers', 'attribute files', 'TODO(import)', 'LFS server', '.ref file',
  // words of the engine underneath, in the words of what they mean (the 2026-10-22 review)
  'Matches regex', 'Use regex', 'Glob or /regex/', 'full payload', 'payload bottlenecks', 'Largest payloads', 'runtime variables', 'per execution', 'No assertions', 'Suggest assertions', 'Working directory', 'Capture: reverse proxy', 'Reverse proxy for one API',
] as const;

/**
 * The names of the AI quality tools' own field and check labels that a person should not have to learn (AU-2): each is said
 * in plain words (Checks, Test cases, Randomness, Run at once, Try again on errors, AI reviewer …). The unit test keeps
 * them out of the strings of the AI screens (the evaluation editor, its checks, the bot-with-sources pickers) and of the docs.
 * (Words the docs use for the idea, not for a label, are in AI_JARGON_SCREEN_ONLY.)
 */
export const AI_JARGON = [
  'Judge provider', 'Judge model', 'Judge options', 'Prompt / LLM', 'expected field', 'Temp.', 'Evaluators', 'Faithfulness (judge)', 'Answer relevance (judge)', 'Groundedness (faithfulness)',
  'Context recall by id', 'Context precision by id', 'Matches snapshot', 'Similarity ≥', 'Token F1 ≥', 'ROUGE-L ≥', 'Calibrate judge',
] as const;
/**
 * Plain names of the common measures of a bot with sources (R-8), shown first in the metric picker; the metric id stays beside
 * them, and the CLI, MCP tools and files keep the ids. A measure not listed here shows the catalogue's own name.
 */
export const PLAIN_METRIC: Record<string, string> = {
  faithfulness: 'Backed by the sources',
  'answer-relevance': 'Answers the question',
  'context-recall-ids': 'All right documents found',
  'context-precision-ids': 'Right documents ranked first',
  'context-recall': 'Right documents found (AI reviewer)',
  'context-precision': 'Right documents first (AI reviewer)',
  'context-relevance': 'Retrieved documents fit the question',
  hallucination: 'Statements no document backs',
  'answer-correctness': 'Matches the reference answer',
  'answer-similarity': 'Close to the reference answer',
  'token-f1': 'Words shared with the reference',
  'recall@k': 'Right documents in the top k',
  'ndcg@k': 'Right documents ranked high',
  mrr: 'How soon a right document appears',
  latency: 'Answered in time',
};

/** Kept out of what the AI screens show, but still the idea's name in the docs. */
export const AI_JARGON_SCREEN_ONLY = ['LLM-as-judge'] as const;
