/** Agents that speak A2A (Agent2Agent): their card (`a2a card`) and a message to them (`a2a send`). */
import type { Command } from 'commander';
import { A2aClient, ApsError } from '@testpion/core';
import { EXIT, green, yellow, dim, bold, cyan, CliError, headerOption, respond } from '../shared.js';
import { numberOption } from './mock-more.js';

interface Flags {
  header?: string[];
  trustInterface?: boolean;
  timeout?: string;
}

const open = async (url: string, o: Flags) => {
  try {
    return await A2aClient.open(url, {
      headers: Object.fromEntries((o.header ?? []).map((h) => headerOption(h)).map((h) => [h.key, h.value])),
      trustInterface: o.trustInterface,
      timeoutMs: numberOption(o.timeout, '--timeout', 1, 3_600_000),
    });
  } catch (e) {
    throw e instanceof ApsError && e.kind === 'ConfigurationError' ? new CliError([e.message, ...(e.suggestions ?? [])].join('\n'), EXIT.CONFIG_ERROR) : e;
  }
};
const shared = (c: Command) =>
  c
    .argument('<url>', 'where the agent runs (its card is read from /.well-known/agent-card.json), or the address of its card')
    .option('-H, --header <header...>', 'a header for the card and every call, "Authorization: Bearer …"')
    .option('--trust-interface', 'send the headers also when the card names an address on another server')
    .option('--timeout <ms>', 'how long to wait for the agent (default: 120000)')
    .option('--json', 'machine-readable output');

export function registerA2aCommands(program: Command): void {
  shared(program.command('a2a-card').description('read the card of an agent that speaks A2A (Agent2Agent) and say what is wrong with it'))
    .option('--strict', 'exit with 1 when something is wrong with the card')
    .action(async (url: string, o: Flags & { strict?: boolean }) => {
      const { agent } = await open(url, o);
      respond(agent, () => {
        console.log(bold(agent.name) + dim(`${agent.version ? ` ${agent.version}` : ''} · A2A ${agent.protocol} over ${agent.binding}${agent.streaming ? ' · streams' : ''}`));
        console.log(dim(agent.url));
        if (agent.description) console.log(agent.description);
        for (const s of agent.skills) console.log(`  ${cyan(s.id)}  ${s.name}${s.description ? dim(` · ${s.description}`) : ''}`);
        for (const p of agent.problems) console.log(yellow(`  ! ${p}`));
        if (!agent.problems.length) console.log(green('  The card has everything it needs.'));
      });
      if (o.strict && agent.problems.length) process.exitCode = EXIT.TEST_FAILURE;
    });

  shared(program.command('a2a-send').description('send a message to an agent that speaks A2A (Agent2Agent) and print its answer'))
    .argument('<message>', 'what to say')
    .option('--context <id>', 'go on with this conversation (the contextId of an earlier answer)')
    .option('--task <id>', 'go on with this task (when the agent asked something)')
    .option('--no-stream', 'do not ask for the answer as a stream')
    .action(async (url: string, message: string, o: Flags & { context?: string; task?: string; stream?: boolean; json?: boolean }) => {
      const client = await open(url, o);
      let said = '';
      const r = await client.send({
        text: message,
        contextId: o.context,
        taskId: o.task,
        stream: o.stream !== false,
        ...(o.json ? {} : { onText: (t: string) => ((said += t), void process.stdout.write(t)) }),
      });
      const failed = r.state === 'failed' || r.state === 'rejected' || r.state === 'canceled' || r.state === 'auth-required';
      respond(r, () => {
        if (!said || failed || r.state === 'input-required') process.stdout.write(`${said ? '\n' : ''}${r.text}`);
        console.log('');
        console.log(dim([r.state && `state ${r.state}`, r.contextId && `--context ${r.contextId}`, r.state === 'input-required' && r.taskId && `--task ${r.taskId}`].filter(Boolean).join(' · ')));
      });
      if (failed) process.exitCode = EXIT.TEST_FAILURE;
    });
}
