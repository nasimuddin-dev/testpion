/**
 * Only the answer to the latest question counts. A view that asks the engine about what is selected (a trace, a file's
 * tests, a comparison) and then selects something else must not show the older answer when it arrives last:
 *
 *   const latest = useRef(latestOnly()).current;
 *   latest(call('traces.get', { id })).then(setTrace);
 *
 * The promise of an overtaken question never settles (its `then` does not run), so nothing has to check a flag.
 */
export function latestOnly(): <T>(p: Promise<T>) => Promise<T> {
  let seq = 0;
  return <T>(p: Promise<T>) => {
    const mine = ++seq;
    return new Promise<T>((resolve, reject) => {
      p.then(
        (v) => mine === seq && resolve(v),
        (e) => mine === seq && reject(e),
      );
    });
  };
}
