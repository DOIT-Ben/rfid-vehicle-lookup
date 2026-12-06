// 按来源计数的固定窗口限流，计数在内存里，服务重启清零
export function createRateLimit({ limit, windowMs }) {
  const hits = new Map();

  return {
    take(key) {
      const now = Date.now();
      let entry = hits.get(key);
      if (!entry || entry.resetAt <= now) {
        prune(now);
        entry = { count: 0, resetAt: now + windowMs };
        hits.set(key, entry);
      }
      entry.count += 1;
      return {
        allowed: entry.count <= limit,
        remaining: Math.max(0, limit - entry.count),
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    },
    reset(key) {
      hits.delete(key);
    },
  };

  // 来源很多时不让计数表无限长：先清过期的，还太长就整表清空
  function prune(now) {
    if (hits.size < 10000) return;
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
    if (hits.size > 50000) hits.clear();
  }
}
