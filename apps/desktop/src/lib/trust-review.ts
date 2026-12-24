import { call } from '../api';
import { useApp } from '../store';
import { plural } from './format';

/**
 * A workspace that asks for more than sending its requests (programs, hosts its scripts send to, secret reads), opened on this
 * computer for the first time: say so once, with the whole list a click away, instead of one question at a time later. Nothing is
 * allowed by this, and what is not allowed is still asked for when it happens.
 */
export async function offerTrustReview(): Promise<void> {
  const ws = useApp.getState().workspace;
  if (!ws || ws.examples) return;
  const r = await call<{ waiting: number; reviewedAt?: string }>('scripts.review', { offered: true }).catch(() => undefined);
  if (!r?.waiting || r.reviewedAt || useApp.getState().workspace?.path !== ws.path) return;
  useApp.getState().toast(`${ws.name} asks for ${plural(r.waiting, 'thing')} that need your say: programs it starts, or what its scripts may read and reach`, 'info', {
    label: 'Review…',
    onClick: () => useApp.getState().openIntent('settings', { tab: 'privacy' }),
  });
}
