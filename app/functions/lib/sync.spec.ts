import { describe, expect, it, vi } from 'vitest';
import { retryRateLimits } from './sync';

const rateLimited = () => Object.assign(new Error('RateLimitExceeded'), { name: 'RateLimitExceeded', status: 429 });

describe('retryRateLimits', () => {
  it('retries nested CMA calls on 429, then returns', async () => {
    const get = vi
      .fn()
      .mockRejectedValueOnce(rateLimited())
      .mockResolvedValueOnce({ sys: { id: 'e1' } });
    const cma = retryRateLimits({ entry: { get } }, [1, 1]);
    await expect(cma.entry.get({ entryId: 'e1' })).resolves.toEqual({ sys: { id: 'e1' } });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('recognises the RPC-shaped error (message only, no status)', async () => {
    const get = vi.fn().mockRejectedValueOnce(new Error('RateLimitExceeded: {"status": 429}')).mockResolvedValueOnce('ok');
    await expect(retryRateLimits({ asset: { getMany: get } }, [1]).asset.getMany()).resolves.toBe('ok');
  });

  it('gives up after the last delay and passes other errors straight through', async () => {
    const limited = vi.fn().mockRejectedValue(rateLimited());
    await expect(retryRateLimits({ asset: { getMany: limited } }, [1, 1]).asset.getMany()).rejects.toThrow('RateLimitExceeded');
    expect(limited).toHaveBeenCalledTimes(3);
    const notFound = vi.fn().mockRejectedValue(Object.assign(new Error('NotFound'), { status: 404 }));
    await expect(retryRateLimits({ entry: { get: notFound } }, [1]).entry.get()).rejects.toThrow('NotFound');
    expect(notFound).toHaveBeenCalledTimes(1);
  });
});
