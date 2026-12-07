interface StreamClock {
  inFlight: number;
  since: number;
  ms: number;
  reportedMs: number;
}

/**
 * The wall time of each stream while at least one of its files is being written. Writes that
 * overlap, such as copies in flight together, count once.
 */
export class StreamWriteTime {
  private readonly streams = new Map<string, StreamClock>();

  /** Counts a write of the stream from now; call the function it returns when the write ends. */
  start(stream: string): () => void {
    const clock = this.clockOf(stream);
    if (clock.inFlight === 0) clock.since = performance.now();
    clock.inFlight += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      clock.inFlight -= 1;
      if (clock.inFlight === 0) clock.ms += performance.now() - clock.since;
    };
  }

  /**
   * The whole milliseconds of the stream's write time, up to now, that no earlier call returned.
   * Successive calls add up to the stream's write time, rounded.
   */
  take(stream: string): number {
    const clock = this.clockOf(stream);
    const inFlightMs = clock.inFlight > 0 ? performance.now() - clock.since : 0;
    const totalMs = Math.round(clock.ms + inFlightMs);
    const ms = totalMs - clock.reportedMs;
    clock.reportedMs = totalMs;
    return ms;
  }

  private clockOf(stream: string): StreamClock {
    let clock = this.streams.get(stream);
    if (!clock) {
      clock = { inFlight: 0, since: 0, ms: 0, reportedMs: 0 };
      this.streams.set(stream, clock);
    }
    return clock;
  }
}
