/**
 * A step or note dropped on the flow canvas stays where it was dropped until the new layout arrives, or for `ms` at
 * most (the move failed): `hold(release)` starts that wait. There is one wait at a time, and the next drag ends it
 * (`cancel`): the release of an earlier drop never fires into a drag that started since, where it would put the dragged
 * step back under the pointer and lose the move.
 */
export function dropHold(ms = 3000): { hold(release: () => void): void; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  return {
    hold(release) {
      cancel();
      timer = setTimeout(() => {
        timer = undefined;
        release();
      }, ms);
    },
    cancel,
  };
}

/** Whether a layout that arrived may drop the kept offset: not while a drag that has moved is using it. */
export const mayReleaseOffset = (drag: { moved: boolean } | undefined): boolean => !drag?.moved;
