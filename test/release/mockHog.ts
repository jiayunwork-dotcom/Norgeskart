// Minimal stand-in for the PostHog symbol-set API, used by the source map
// release tests so no network access or real credentials are required. It
// implements just enough of the bulk upload flow for @posthog/cli:
// release lookup/create, bulk_check_upload, bulk_start_upload with presigned
// PUT targets, and bulk_finish_upload. Every request is recorded so tests can
// assert what the release pipeline actually sent.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export type MockHogMode = 'success' | 'fail-chunk' | 'fail-finish' | 'fail-all';

export interface MockRequest {
  method: string;
  url: string;
  hasAuth: boolean;
  body: string;
}

export interface MockHog {
  url: string;
  requests: MockRequest[];
  close: () => Promise<void>;
}

const hexToUuid = (hex: string): string => {
  const trimmed = hex.slice(0, 32).padEnd(32, '0');
  return `${trimmed.slice(0, 8)}-${trimmed.slice(8, 12)}-${trimmed.slice(
    12,
    16,
  )}-${trimmed.slice(16, 20)}-${trimmed.slice(20)}`;
};

export function startMockHog(mode: MockHogMode): Promise<MockHog> {
  const requests: MockRequest[] = [];
  // Chunk selected for rejection in fail-chunk mode, derived from the actual
  // upload request so the mock does not depend on build-generated chunk IDs.
  let failingChunk: string | null = null;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = req.url ?? '/';
      requests.push({
        method: req.method ?? 'GET',
        url,
        hasAuth: Boolean(req.headers.authorization),
        body: raw.toString('utf8'),
      });

      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      if (mode === 'fail-all') {
        return send(403, { detail: 'mockhog rejects every request' });
      }

      if (url.endsWith('/bulk_check_upload')) {
        const payload = JSON.parse(raw.toString('utf8') || '{}') as {
          symbol_sets?: { chunk_id: string }[];
        };
        return send(200, {
          symbol_sets: (payload.symbol_sets ?? []).map((set) => ({
            chunk_id: set.chunk_id,
            status: 'upload',
          })),
        });
      }

      // Existing release lookup: a 404 makes the CLI create one below.
      if (url.includes('/releases/hash/')) {
        return send(404, { detail: 'not found' });
      }

      if (url.includes('/error_tracking/releases')) {
        const payload = JSON.parse(raw.toString('utf8') || '{}') as {
          hash_id?: string;
          version?: string;
          project?: string;
        };
        const hashId = payload.hash_id ?? '0'.repeat(128);
        return send(200, {
          id: hexToUuid(hashId),
          hash_id: hashId,
          version: payload.version ?? 'unknown',
          project: payload.project ?? 'norgeskart',
        });
      }

      if (url.endsWith('/bulk_start_upload')) {
        const payload = JSON.parse(raw.toString('utf8') || '{}') as {
          symbol_sets?: { chunk_id: string; content_hash: string }[];
        };
        const idMap: Record<string, unknown> = {};
        for (const set of payload.symbol_sets ?? []) {
          idMap[set.chunk_id] = {
            symbol_set_id: set.chunk_id,
            hash_id: set.content_hash,
            chunk_ids_to_upload: [set.chunk_id],
            presigned_url: {
              url: `${base}/presigned/${set.chunk_id}`,
              fields: {},
            },
            fallback_presigned_url: {
              url: `${base}/presigned-fallback/${set.chunk_id}`,
              fields: {},
            },
            presigned_put_url: `${base}/presigned-put/${set.chunk_id}`,
            fallback_presigned_put_url: `${base}/presigned-put-fallback/${set.chunk_id}`,
          };
        }
        const chunkIds = (payload.symbol_sets ?? []).map((set) => set.chunk_id);
        if (mode === 'fail-chunk' && chunkIds.length > 0) {
          // Reject the last symbol set; the others are accepted first, which
          // reproduces a partial acceptance followed by a server rejection.
          failingChunk = chunkIds[chunkIds.length - 1]!;
        }
        return send(200, { id_map: idMap });
      }

      if (url.includes('/presigned')) {
        if (
          mode === 'fail-chunk' &&
          failingChunk &&
          url.includes(failingChunk)
        ) {
          return send(500, { detail: 'mockhog rejects one symbol set' });
        }
        res.writeHead(200);
        return res.end();
      }

      if (url.endsWith('/bulk_finish_upload')) {
        if (mode === 'fail-finish') {
          return send(500, { detail: 'mockhog rejects finalization' });
        }
        return send(200, { ok: true });
      }

      return send(200, { ok: true, unhandled: url });
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () =>
          new Promise<void>((resolveClose, rejectClose) =>
            server.close((error) =>
              error ? rejectClose(error) : resolveClose(),
            ),
          ),
      });
    });
  });
}
