export class CrashTracker {
  private events: number[] = [];

  constructor(
    private readonly windowMs: number,
    private readonly threshold: number
  ) {}

  record(timestamp: number = Date.now()): void {
    this.events.push(timestamp);
    this.prune(timestamp);
  }

  shouldStop(timestamp: number = Date.now()): boolean {
    this.prune(timestamp);
    return this.events.length >= this.threshold;
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.events.length > 0 && this.events[0]! < cutoff) {
      this.events.shift();
    }
  }
}
