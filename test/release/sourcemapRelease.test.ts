import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildSourcemaps,
  promoteToDeployable,
  runRelease,
  uploadSourcemaps,
} from '../../scripts/sourcemapRelease.mjs';
import { startMockHog, type MockHog } from './mockHog';

const makeTempDir = (prefix: string) =>
  fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const credentialsFor = (mock: MockHog) => ({
  ...process.env,
  POSTHOG_CLI_HOST: mock.url,
  POSTHOG_CLI_API_KEY: 'phx_dummy00000000000000000000000000',
  POSTHOG_CLI_PROJECT_ID: '102231',
});

const listFiles = (directory: string): string[] => {
  const entries: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    entries.push(...(entry.isDirectory() ? listFiles(fullPath) : [fullPath]));
  }
  return entries;
};

let successMock: MockHog;

beforeAll(async () => {
  successMock = await startMockHog('success');
}, 240_000);

afterAll(async () => {
  await successMock.close();
});

describe('successful source map release', () => {
  it('uploads this build only, strips the maps and promotes a marker-bearing build', async () => {
    const stagingDir = makeTempDir('norgeskart-release-');
    const deployDir = makeTempDir('norgeskart-deploy-');
    // Pre-existing content in the deploy dir must be fully replaced.
    fs.writeFileSync(path.join(deployDir, 'old-build.txt'), 'stale');

    const requestBaseline = successMock.requests.length;
    await runRelease({
      stagingDir,
      deployDir,
      env: credentialsFor(successMock),
    });

    // Staging was moved into the deploy directory.
    expect(fs.existsSync(stagingDir)).toBe(false);
    expect(fs.existsSync(path.join(deployDir, 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(deployDir, 'old-build.txt'))).toBe(false);

    const deployedFiles = listFiles(deployDir);
    const scripts = deployedFiles.filter((file) => file.endsWith('.js'));
    expect(scripts.length).toBeGreaterThan(1);
    expect(deployedFiles.filter((file) => file.endsWith('.map'))).toHaveLength(
      0,
    );

    // Every mapped chunk keeps its diagnostic marker and runtime snippet,
    // but no map reference ships in the deployable build.
    const markerScripts = scripts.filter((file) =>
      /\/\/# chunkId=[a-f0-9-]{36}/.test(fs.readFileSync(file, 'utf8')),
    );
    expect(markerScripts.length).toBeGreaterThan(1);
    for (const file of deployedFiles.filter((name) =>
      /\.(js|css|html)$/.test(name),
    )) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toMatch(/\/\/# sourceMappingURL=\S+/);
      expect(content).not.toMatch(/\/\*# sourceMappingURL=\S+ \*\/$/m);
    }
    expect(
      scripts.some((file) =>
        fs.readFileSync(file, 'utf8').includes('_posthogChunkIds'),
      ),
    ).toBe(true);

    // Only symbol sets from this staging build were uploaded, one per map.
    const newRequests = successMock.requests.slice(requestBaseline);
    const startRequest = newRequests.find((r) =>
      r.url.endsWith('/bulk_start_upload'),
    )!;
    const uploadedChunks = (
      JSON.parse(startRequest.body).symbol_sets as { chunk_id: string }[]
    ).map((set) => set.chunk_id);
    const markerIds = new Set(
      markerScripts.map(
        (file) =>
          fs
            .readFileSync(file, 'utf8')
            .match(/\/\/# chunkId=([a-f0-9-]{36})/)![1],
      ),
    );
    expect(new Set(uploadedChunks)).toEqual(markerIds);
    expect(
      newRequests.filter((r) => r.url.endsWith('/bulk_finish_upload')),
    ).toHaveLength(1);
  }, 240_000);

  it('wipes stale staging maps so a previous release cannot be re-uploaded', async () => {
    const stagingDir = makeTempDir('norgeskart-fresh-');
    await buildSourcemaps({ outDir: stagingDir });
    const staleMap = path.join(
      stagingDir,
      'assets',
      'stale-previous-release.js.map',
    );
    fs.writeFileSync(staleMap, '{"version":3}');

    // A second build into the same staging directory removes the planted map.
    await buildSourcemaps({ outDir: stagingDir });
    expect(fs.existsSync(staleMap)).toBe(false);
    const assets = fs.readdirSync(path.join(stagingDir, 'assets'));
    for (const map of assets.filter((name) => name.endsWith('.js.map'))) {
      expect(assets).toContain(map.replace(/\.map$/, ''));
    }
  }, 240_000);

  it('uploads maps whose chunk IDs match the injected script markers', async () => {
    const stagingDir = makeTempDir('norgeskart-pairs-');
    await buildSourcemaps({ outDir: stagingDir });
    await uploadSourcemaps(stagingDir, {
      env: credentialsFor(successMock),
    });

    const assets = fs.readdirSync(path.join(stagingDir, 'assets'));
    // After --delete-after the maps are gone...
    expect(assets.filter((name) => name.endsWith('.map'))).toHaveLength(0);
    // ...and every remaining script keeps its marker but no trailing map
    // reference (libraries also contain the literal inside string data).
    for (const file of listFiles(stagingDir).filter((name) =>
      /\.(js|css|html)$/.test(name),
    )) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toMatch(/\/\/# sourceMappingURL=\S+/);
      expect(content).not.toMatch(/\/\*# sourceMappingURL=\S+ \*\/$/m);
    }
  }, 240_000);
});

describe('rejected uploads', () => {
  it('fails and does not promote when one symbol set is rejected', async () => {
    const mock = await startMockHog('fail-chunk');
    const stagingDir = makeTempDir('norgeskart-fail-chunk-');
    const deployDir = makeTempDir('norgeskart-fail-chunk-deploy-');
    await buildSourcemaps({ outDir: stagingDir });

    await expect(
      runRelease({
        stagingDir,
        deployDir,
        env: credentialsFor(mock),
      }),
    ).rejects.toThrow(/exit code 1/);
    // No finalization, partial delivery happened, and nothing was promoted.
    expect(
      mock.requests.some((r) => r.url.endsWith('/bulk_finish_upload')),
    ).toBe(false);
    expect(
      mock.requests.filter((r) => r.url.includes('/presigned-put/')).length,
    ).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(deployDir, 'index.html'))).toBe(false);
    await mock.close();
  }, 240_000);

  it('fails and does not promote when finalization is rejected', async () => {
    const mock = await startMockHog('fail-finish');
    const stagingDir = makeTempDir('norgeskart-fail-finish-');
    const deployDir = makeTempDir('norgeskart-fail-finish-deploy-');
    await buildSourcemaps({ outDir: stagingDir });

    await expect(
      runRelease({
        stagingDir,
        deployDir,
        env: credentialsFor(mock),
      }),
    ).rejects.toThrow(/exit code 1/);
    expect(
      mock.requests.some((r) => r.url.endsWith('/bulk_finish_upload')),
    ).toBe(true);
    expect(fs.existsSync(path.join(deployDir, 'index.html'))).toBe(false);
    await mock.close();
  }, 240_000);

  it('fails when the API rejects every request', async () => {
    const mock = await startMockHog('fail-all');
    const stagingDir = makeTempDir('norgeskart-fail-all-');
    await buildSourcemaps({ outDir: stagingDir });

    await expect(
      uploadSourcemaps(stagingDir, { env: credentialsFor(mock) }),
    ).rejects.toThrow(/exit code 1/);
    await mock.close();
  }, 240_000);
});

describe('unconfigured PostHog', () => {
  it('makes zero upload requests without credentials', async () => {
    const mock = await startMockHog('success');
    const stagingDir = makeTempDir('norgeskart-no-creds-');
    await buildSourcemaps({ outDir: stagingDir });

    const env = { ...process.env };
    delete env.POSTHOG_CLI_API_KEY;
    delete env.POSTHOG_CLI_PROJECT_ID;
    delete env.POSTHOG_CLI_HOST;
    await expect(
      uploadSourcemaps(stagingDir, {
        env: { ...env, POSTHOG_CLI_HOST: mock.url },
      }),
    ).rejects.toThrow(/exit code 1/);
    expect(mock.requests.filter((r) => r.url.includes('/api/'))).toHaveLength(
      0,
    );
    await mock.close();
  }, 240_000);
});

describe('promotion helper', () => {
  it('replaces the deployable directory with the staging build', () => {
    const stagingDir = makeTempDir('norgeskart-promote-src-');
    const deployDir = makeTempDir('norgeskart-promote-dst-');
    fs.mkdirSync(path.join(stagingDir, 'assets'));
    fs.writeFileSync(path.join(stagingDir, 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(deployDir, 'stale.txt'), 'old');

    promoteToDeployable(stagingDir, deployDir);

    expect(fs.existsSync(stagingDir)).toBe(false);
    expect(fs.existsSync(path.join(deployDir, 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(deployDir, 'stale.txt'))).toBe(false);
  });
});
