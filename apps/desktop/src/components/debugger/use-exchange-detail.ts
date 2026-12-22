import { useEffect, useRef, useState } from 'react';
import { call } from '../../api';
import type { Exchange } from './model';

/**
 * Answers to questions asked one after another, where only the last question counts (the exchange selected now): an
 * answer to an earlier question is dropped, whenever it arrives. Selecting row A (a large body, slow to read) and then
 * row B never ends with A in the inspector.
 */
export function latestOnly<T>(): { ask(question: Promise<T>, answer: (v: T) => void, failed: () => void): void; cancel(): void } {
  let latest = 0;
  return {
    ask(question, answer, failed) {
      const mine = ++latest;
      question.then(
        (v) => mine === latest && answer(v),
        () => mine === latest && failed(),
      );
    },
    cancel() {
      latest++;
    },
  };
}

/** The exchange read last, only when it is the selected one: what an action on "the selected exchange" may use. */
export function detailOf<T extends { id: string }>(loaded: T | undefined, selected: string | undefined): T | undefined {
  return selected !== undefined && loaded?.id === selected ? loaded : undefined;
}

/**
 * The selected exchange in full (`debug.exchange`), read again when its row changes. The inspector keeps the one it
 * shows until the next has arrived (no empty flash between rows); `detailOf` says whether that is the selected one.
 */
export function useExchangeDetail(selected: string | undefined, row: unknown): [Exchange | undefined, (e: Exchange | undefined) => void] {
  const [detail, setDetail] = useState<Exchange>();
  const asked = useRef(latestOnly<Exchange>());
  useEffect(() => {
    if (!selected) return (asked.current.cancel(), setDetail(undefined));
    asked.current.ask(call<Exchange>('debug.exchange', { id: selected }), setDetail, () => setDetail(undefined));
  }, [selected, row]);
  useEffect(() => () => asked.current.cancel(), []);
  return [detail, setDetail];
}
