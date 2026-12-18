// keyreq.ts — when the panel sends a keyframe out of turn.
//
// The bridge drops video until the next keyframe whenever it has lost its place (a stream that
// does not start with one, a decode-queue overflow, a frame its decoder refused) and asks for one
// with a KeyRequest. Bridges from before that message only say so in a log line, which counts the
// same. The panel answers with the next frame encoded as a keyframe: at most one forced keyframe per
// KEYREQ_MIN_MS (eyepiece-pc's limit too), so a burst of requests costs one keyframe.
//
// Pure logic (no browser objects), so it runs under node's test runner; the clock is passed in.

export const KEYREQ_MIN_MS = 250;

/** A bridge log line that means the same as a KeyRequest (bridges before KeyRequest). */
export const asksForKeyframe = (line: string) => /waiting for (the )?next keyframe/i.test(line);

export class KeyRequests {
  private wanted = false;
  private last = -Infinity;
  private readonly now: () => number;

  constructor(now: () => number) { this.now = now; }

  /** A request is waiting for the next frame. */
  get pending(): boolean { return this.wanted; }

  /** A request is waiting and `take` would answer it now. */
  get due(): boolean { return this.wanted && this.now() - this.last >= KEYREQ_MIN_MS; }

  /** The bridge asked for a keyframe. */
  request(): void { this.wanted = true; }

  /** Whether the frame about to be encoded is to be the requested keyframe; true at most once per
   *  KEYREQ_MIN_MS. A request held back by that limit stays pending for a later frame. */
  take(): boolean {
    if (!this.wanted || this.now() - this.last < KEYREQ_MIN_MS) return false;
    this.wanted = false;
    this.last = this.now();
    return true;
  }

  /** A keyframe goes out anyway (the periodic one, the writer's recovery): it answers any
   *  request, and the limit counts from it. */
  sent(): void {
    this.wanted = false;
    this.last = this.now();
  }
}
