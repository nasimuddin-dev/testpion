/**
 * A run builds only the modules of the command it names (index.ts, MODULES). What it builds must be what the whole command line has for
 * that command: a module missing from the table would take a subcommand or an option away without a word.
 */
import { describe, expect, it } from 'vitest';
import type { Command } from 'commander';
import { buildProgram } from '../../packages/cli/src/index.js';
import { LEGACY, topCommand } from '../../packages/cli/src/groups.js';

const tree = (c: Command): unknown => ({
  name: c.name(),
  aliases: c.aliases(),
  help: c.helpInformation(),
  default: (c as unknown as { _defaultCommandName?: string })._defaultCommandName,
  runs: !!(c as unknown as { _actionHandler?: unknown })._actionHandler,
  commands: c.commands.map(tree),
});

describe('the command line built for one command', () => {
  const whole = buildProgram();

  it('has every top-level command, each the same as in the whole command line', () => {
    expect(whole.commands.length).toBeGreaterThan(50);
    for (const c of whole.commands) {
      const one = buildProgram(c.name());
      expect(one.commands.map((x) => x.name()), `${c.name()}: add the module to MODULES in packages/cli/src/index.ts`).toEqual([c.name()]);
      expect(tree(one.commands[0]!), c.name()).toEqual(tree(c));
    }
  });

  it('builds everything for a word that is no command, for help and for an option', () => {
    for (const word of ['colections', 'help', '--help', '', undefined]) expect(buildProgram(word).commands.length, String(word)).toBe(whole.commands.length);
  });

  it('knows a group by its other name, and the old spellings by their group', () => {
    expect(topCommand('debugger')).toBe('debug');
    expect(topCommand('collections')).toBe('collections');
    expect(topCommand(undefined)).toBeUndefined();
    for (const to of Object.values(LEGACY)) expect(buildProgram(to.split(' ')[0]).commands.length, to).toBe(1);
  });
});
