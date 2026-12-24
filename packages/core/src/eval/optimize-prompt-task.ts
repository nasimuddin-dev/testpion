/** The prompt and schema of the AI task `optimize-prompt` (a leaf module: the task registry and the loop in runner/optimize-prompt.ts import it). */
export const OPTIMIZE_PROMPT_INSTRUCTION = [
  'You improve the prompt of an AI evaluation. The context holds `prompt` and `system` (the best wording so far), `passed` (how many cases pass with it), `failures` (cases that fail: `sent` is what the model was sent, `reply` its answer, `expected` the answer wanted when there is one, `failedChecks` what each check said), `passing` (a few cases that already pass and must keep passing) and `tried` (earlier rewrites and how they did).',
  'Find what the failures have in common and rewrite the prompt (and the system prompt when that is the better place) so that such cases pass: say the task, the allowed answers and the output format exactly, settle what is ambiguous, name the borderline rule. Change what the failures call for and leave the rest. Do not repeat a rewrite in `tried` that did not help.',
  'Never copy a case, its answer or its wording into the prompt, and never write a rule that fits only one case: the new prompt is scored on cases you have not been shown. If an example helps, invent one.',
  'Keep every {{placeholder}} exactly as it is written, in the same one of the two texts, and add no other. Keep the language the prompt is written in.',
  'Answer with one JSON object: {"prompt": the whole new prompt, "system": the whole new system prompt (leave it out when there is none and none is needed), "changes": one or two sentences saying what you changed and which failures it is for}. Output only the JSON object.',
].join('\n');

export const OPTIMIZE_PROMPT_SCHEMA = {
  type: 'object',
  required: ['prompt', 'changes'],
  properties: { prompt: { type: 'string', minLength: 1 }, system: { type: 'string' }, changes: { type: 'string' } },
};
