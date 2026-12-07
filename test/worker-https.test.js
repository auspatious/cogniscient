import { describe, it, expect } from 'vitest';
import worker, { httpsRedirect } from '../worker/index.js';

describe('httpsRedirect', () => {
  it('redirects HTTP GET on production host to HTTPS with 301, preserving path and query', () => {
    const req = new Request(
      'http://cogniscient.auspatious.com/?bbox=151.15_-33.92_151.30_-33.80&datetime=2026-11-04',
      { method: 'GET' },
    );
    const res = httpsRedirect(req);
    expect(res).not.toBeNull();
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe(
      'https://cogniscient.auspatious.com/?bbox=151.15_-33.92_151.30_-33.80&datetime=2026-11-04',
    );
  });

  it('redirects HTTP HEAD on workers.dev preview host with 301', () => {
    const req = new Request('http://image-exporter.alex-e5b.workers.dev/og.jpg?foo=bar', {
      method: 'HEAD',
    });
    const res = httpsRedirect(req);
    expect(res).not.toBeNull();
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe(
      'https://image-exporter.alex-e5b.workers.dev/og.jpg?foo=bar',
    );
  });

  it('redirects HTTP POST with 308 to preserve method and body', () => {
    const req = new Request('http://cogniscient.auspatious.com/api/magic-search', {
      method: 'POST',
    });
    const res = httpsRedirect(req);
    expect(res).not.toBeNull();
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(
      'https://cogniscient.auspatious.com/api/magic-search',
    );
  });

  it('does not redirect HTTPS requests', () => {
    const req = new Request('https://cogniscient.auspatious.com/', { method: 'GET' });
    expect(httpsRedirect(req)).toBeNull();
  });

  it('does not redirect local dev hosts over HTTP', () => {
    for (const host of ['localhost:8787', '127.0.0.1:8787', '[::1]:8787', '0.0.0.0:8787']) {
      const req = new Request(`http://${host}/`, { method: 'GET' });
      expect(httpsRedirect(req)).toBeNull();
    }
  });

  it('short-circuits worker.fetch before touching ASSETS on HTTP requests', async () => {
    let assetsCalled = false;
    const env = {
      ASSETS: {
        fetch: async () => {
          assetsCalled = true;
          return new Response('ok');
        },
      },
    };
    const req = new Request('http://cogniscient.auspatious.com/assets/app.js');
    const res = await worker.fetch(req, env, {});
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('https://cogniscient.auspatious.com/assets/app.js');
    expect(assetsCalled).toBe(false);
  });
});
