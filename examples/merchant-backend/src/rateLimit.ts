/**
 * Fixed window counter per key, kept in memory.
 *
 * Good enough for one process. Several instances behind a load balancer need a shared
 * store (Redis or your database) or each one counts separately.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts one hit. Returns seconds to wait when the limit is exceeded, otherwise null. */
  hit(key: string): number | null {
    const now = this.now();
    this.sweep(now);

    const window = this.windows.get(key);
    if (!window || window.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + this.windowMs });
      return null;
    }
    if (window.count >= this.limit) {
      return Math.max(1, Math.ceil((window.resetAt - now) / 1000));
    }
    window.count++;
    return null;
  }

  private sweep(now: number): void {
    // Cheap bound on memory: drop expired windows once the map grows.
    if (this.windows.size < 10_000) {
      return;
    }
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) {
        this.windows.delete(key);
      }
    }
  }
}
