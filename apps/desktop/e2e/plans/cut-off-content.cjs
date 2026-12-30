// Nothing is cut off where it cannot be reached. In the smallest window the app allows (960 x 600), every view and each of its tabs is
// opened, and each box that hides what does not fit is checked: text or a control past its edge that no scrollbar brings into view is a
// fault (CUT_OFF in lib.cjs). The editors are in cut-off-editors. Part of the end-to-end UI regression suite.
const { withExpect, stepOf, CUT_OFF, windowSize } = require('../lib.cjs');

const step = stepOf(CUT_OFF);
const VIEWS = ['Home', 'Tests', 'Monitors', 'Environments', 'History', 'Traces', 'Git', 'Load', 'Debugger', 'AI Quality', 'RAG', 'Settings'];
const steps = [
  ['smallest-window', windowSize(960, 600), false],
  ...VIEWS.map((v) => step(`view-${v.toLowerCase().replace(/\W+/g, '-')}`, `const r = await __t.view(${JSON.stringify(v)}); if (r !== 'ok' && r !== true && r !== undefined) return 'NO VIEW: ' + r; await __t.sleep(500); return whole(${JSON.stringify(v)});`)),
];

module.exports = withExpect(steps, Object.fromEntries(steps.slice(1).map((s) => [s[0], /^ok$/])));
