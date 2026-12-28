/**
 * Hide secrets on the screen: what the window needs to find them. The values stay here; the window gets fingerprints
 * (shared/secret-cover.ts), made with a key of this session.
 */
import { randomInt } from 'node:crypto';
import { coverKey, fingerprintSecrets, secretKeys, workspaceSecrets, type SecretPrints } from '@testpion/core';
import type { Backend } from './backend.js';

/** Calls after which a value may be new although no file was written (a send whose script set a variable, a sign-in). */
const MAY_LEARN = /^(http|graphql|grpc|ws|mcp|tests|run|env|vars|currentValues|settings|team|secrets|auth|col|flow)[.\w]*/;

export class SecretCover {
  private readonly key = coverKey((below) => randomInt(below));
  private sent = '';

  constructor(private readonly be: Backend) {}

  /** Every secret value this workspace can use on this computer: of its environments, the current values, and what sends resolved. */
  private values(): Set<string> {
    const be = this.be;
    const out = new Set<string>(be.logger.redactor.knownSecrets());
    const add = (v: unknown) => {
      if (typeof v === 'string') out.add(v);
      else if (v !== undefined && v !== null) out.add(JSON.stringify(v));
    };
    const sensitive = (v: { key: string; secret?: boolean }) => !!v.secret || be.logger.redactor.isSensitiveKey(v.key);
    for (const v of be.settings.globalVariables ?? []) if (sensitive(v)) add(v.value);
    const current = (scope: 'environment' | 'globals' | 'collectionVariables', owner: string, marked: ReadonlySet<string> = new Set()) => {
      const kept = be.currentValues?.secretKeysOf(scope, owner) ?? new Set<string>();
      for (const [k, v] of Object.entries(be.currentValues?.get(scope, owner) ?? {})) if (kept.has(k) || marked.has(k) || be.logger.redactor.isSensitiveKey(k)) add(v);
    };
    current('globals', '');
    if (!be.store) return out;
    const secrets = workspaceSecrets(be.secrets, be.store);
    for (const v of be.store.workspace.variables ?? []) if (sensitive(v)) add(v.value);
    for (const env of be.store.listEnvironments()) {
      const marked = new Set<string>();
      for (const v of env.variables ?? []) {
        if (v.secret) marked.add(v.key);
        if (v.secret) add(secrets.get(secretKeys.envVar(env.id, v.key)));
        if (sensitive(v)) add(v.value);
      }
      current('environment', env.id, marked);
    }
    return out;
  }

  prints(): SecretPrints {
    return fingerprintSecrets(this.values(), this.key, this.be.settings.redactFields);
  }

  /** After a call: tell the windows about new values before the call's answer reaches them. Only while the switch is on. */
  afterCall(method: string, wrote: boolean): void {
    if (!this.be.settings.screenPrivacy || !(wrote || MAY_LEARN.test(method))) return;
    try {
      const next = this.prints();
      const text = JSON.stringify(next);
      if (text === this.sent) return;
      this.sent = text;
      this.be.host.emit('secrets.prints', next);
    } catch (e) {
      // the call itself worked: the window keeps the fingerprints it has
      this.be.logger.warn(`Hide secrets: the list of values could not be renewed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
