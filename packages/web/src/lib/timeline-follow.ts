const TAIL_TOLERANCE_PX = 72;

type TimelineViewport = Pick<HTMLElement, 'clientHeight' | 'scrollHeight' | 'scrollTop'>;

/** Keep following new output only while the reader is near the end of the timeline. */
export function isNearTimelineTail(viewport: TimelineViewport): boolean {
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= TAIL_TOLERANCE_PX;
}

export function syncTimelineTail(viewport: TimelineViewport | null, following: boolean): void {
  if (following && viewport?.clientHeight) viewport.scrollTop = viewport.scrollHeight;
}
