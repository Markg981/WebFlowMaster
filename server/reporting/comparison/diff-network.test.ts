import { describe, expect, it } from 'vitest';
import { comparisonPolicyOf, type NetworkCheckpointEntry } from '@shared/comparison';
import { diffNetwork } from './diff-network';
import { stepsWith } from './test-fixtures';

const e = (over: Partial<NetworkCheckpointEntry> = {}): NetworkCheckpointEntry => ({
  method: 'GET',
  path: '/api/orders',
  query: [],
  requestBodyHash: null,
  status: 200,
  ...over,
});
const net = (...entries: NetworkCheckpointEntry[]) =>
  stepsWith('network', { name: 'calls', data: { entries } });
const policy = comparisonPolicyOf({});
const paths = (d: { path: string }[]) => d.map((x) => x.path);

describe('diffNetwork', () => {
  it('finds nothing between the same calls, whatever their order', () => {
    expect(
      diffNetwork(net(e(), e({ method: 'POST' })), net(e({ method: 'POST' }), e()), policy),
    ).toEqual([]);
  });

  it('reports a call made a different number of times, a status and a request body', () => {
    const d = diffNetwork(
      net(e(), e({ path: '/api/lines' }), e({ method: 'POST', requestBodyHash: 'a' })),
      net(
        e(),
        e(),
        e({ path: '/api/lines', status: 500 }),
        e({ method: 'POST', requestBodyHash: 'b' }),
      ),
      policy,
    );
    expect(paths(d).sort()).toEqual([
      'requests[GET /api/lines].status',
      'requests[GET /api/orders].count',
      'requests[POST /api/orders].requestBody',
    ]);
  });

  it('counts only the paths the policy includes, and drops the ignored query parameters', () => {
    const a = net(e({ query: ['_=1', 'id=7'] }), e({ path: '/static/app.js' }));
    const b = net(e({ query: ['_=2', 'id=7'] }));
    expect(paths(diffNetwork(a, b, policy))).toEqual([
      'requests[GET /api/orders?_=1&id=7].count',
      'requests[GET /api/orders?_=2&id=7].count',
    ]);
    const ignoring = comparisonPolicyOf({ network: { ignoreQueryParams: ['_'] } });
    expect(diffNetwork(a, b, ignoring)).toEqual([]);
    const everything = comparisonPolicyOf({ network: { include: [], ignoreQueryParams: ['_'] } });
    expect(paths(diffNetwork(a, b, everything))).toEqual(['requests[GET /static/app.js].count']);
  });

  it('marks a different call count informative only when the policy says so', () => {
    const a = net(e(), e({ path: '/api/lines', status: 200 }));
    const b = net(e(), e(), e({ path: '/api/lines', status: 500 }));
    const severityOf = (d: { path: string; severity?: string }[], p: string) =>
      d.find((x) => x.path === p)?.severity;
    const strict = diffNetwork(a, b, policy);
    expect(severityOf(strict, 'requests[GET /api/orders].count')).not.toBe('informative');
    const lenient = diffNetwork(a, b, comparisonPolicyOf({ network: { counts: 'informative' } }));
    expect(severityOf(lenient, 'requests[GET /api/orders].count')).toBe('informative');
    // Only the count relaxes: a different status still blocks.
    expect(severityOf(lenient, 'requests[GET /api/lines].status')).not.toBe('informative');
  });

  describe('network.unstableCounts', () => {
    const unstable = comparisonPolicyOf({
      network: { unstableCounts: ['GET /api/orders*'] },
    });
    const severityOf = (d: { path: string; severity?: string }[], p: string) =>
      d.find((x) => x.path === p)?.severity;

    it('is informative when both sides made the matching call at least once', () => {
      const d = diffNetwork(net(e()), net(e(), e()), unstable);
      expect(severityOf(d, 'requests[GET /api/orders].count')).toBe('informative');
    });

    it('stays blocking when one side made no call (0 vs N)', () => {
      const d = diffNetwork(net(), net(e(), e()), unstable);
      expect(paths(d)).toEqual(['requests[GET /api/orders].count']);
      expect(severityOf(d, 'requests[GET /api/orders].count')).not.toBe('informative');
    });

    it('stays blocking for a call that matches no glob, and for other paths', () => {
      const d = diffNetwork(
        net(e({ path: '/api/lines' }), e()),
        net(e({ path: '/api/lines' }), e({ path: '/api/lines' }), e({ status: 500 })),
        unstable,
      );
      expect(severityOf(d, 'requests[GET /api/lines].count')).not.toBe('informative');
      expect(severityOf(d, 'requests[GET /api/orders].status')).not.toBe('informative');
    });
  });

  it('compares the response hashes only when the policy asks, and only where both have one', () => {
    const a = net(e({ responseBodyHash: 'x' }), e({ path: '/api/img' }));
    const b = net(e({ responseBodyHash: 'y' }), e({ path: '/api/img', responseBodyHash: 'z' }));
    expect(diffNetwork(a, b, policy)).toEqual([]);
    const hashing = comparisonPolicyOf({ network: { compareResponseHash: true } });
    expect(paths(diffNetwork(a, b, hashing))).toEqual(['requests[GET /api/orders].responseBody']);
  });
});
