/**
 * Runs `run` once after a burst of signals: when `quiet` ms passed without one, and at the latest `most` ms after the first. Without the
 * second limit a steady stream (signals closer together than `quiet`) would put it off for as long as the stream lasts.
 */
export function afterBurst(run: () => void, quiet: number, most: number): { signal(): void; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let first: number | undefined;
  const cancel = () => {
    clearTimeout(timer);
    first = undefined;
  };
  return {
    signal() {
      const now = Date.now();
      first ??= now;
      clearTimeout(timer);
      timer = setTimeout(() => {
        first = undefined;
        run();
      }, Math.max(0, Math.min(quiet, first + most - now)));
    },
    cancel,
  };
}
