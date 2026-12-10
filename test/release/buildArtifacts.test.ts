import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const viteBin = path.join(repoRoot, 'node_modules', '.bin', 'vite');

function listFiles(directory: string): string[] {
  const entries: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    entries.push(...(entry.isDirectory() ? listFiles(fullPath) : [fullPath]));
  }
  return entries;
}

function runViteBuild(outDir: string, sourcemaps: boolean) {
  const result = spawnSync(
    viteBin,
    ['build', '--bypass-lock', '--outDir', outDir, '--emptyOutDir'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        NORGESKART_SOURCEMAPS: sourcemaps ? 'true' : '',
      },
    },
  );
  expect({
    status: result.status,
    stderr: result.stderr,
  }).toMatchObject({ status: 0 });
}

describe('deployable build output', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'norgeskart-dist-'));

  it('contains no source maps, mapping references or PostHog markers', () => {
    runViteBuild(outDir, false);
    const files = listFiles(outDir);
    const textFiles = files.filter((file) => /\.(js|css|html)$/.test(file));

    expect(files.filter((file) => file.endsWith('.map'))).toHaveLength(0);
    for (const file of textFiles) {
      const content = fs.readFileSync(file, 'utf8');
      // Only trailing reference comments count; libraries also contain the
      // literal "sourceMappingURL" inside regexes and inline data maps.
      expect(content).not.toMatch(/\/\/# sourceMappingURL=\S+/);
      expect(content).not.toMatch(/\/\*# sourceMappingURL=\S+ \*\/$/m);
      // The PostHog SDK itself reads globalThis._posthogChunkIds, but the
      // CLI's injected `//# chunkId=` marker must never ship in the image.
      expect(content).not.toMatch(/\/\/# chunkId=[a-f0-9-]{36}/);
    }
  }, 240_000);

  it('still emits the homepage, lazy-loaded chunks and the map worker', () => {
    const assets = fs
      .readdirSync(path.join(outDir, 'assets'))
      .filter((name) => name.endsWith('.js'));
    const indexHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    const entry = assets.find((name) => name.startsWith('index-'));
    const worker = assets.find((name) =>
      name.startsWith('maplibre-gl-worker-'),
    );

    expect(entry).toBeDefined();
    expect(indexHtml).toContain(`/assets/${entry}`);
    expect(worker).toBeDefined();
    expect(fs.existsSync(path.join(outDir, 'assets', worker!))).toBe(true);
    expect(assets.length).toBeGreaterThan(2);
  });
});

describe('source map staging build', () => {
  const stagingDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'norgeskart-sourcemaps-'),
  );

  it('emits a map for every script that references one and keeps pairs intact', () => {
    runViteBuild(stagingDir, true);
    const assets = fs.readdirSync(path.join(stagingDir, 'assets'));
    const scripts = assets.filter((name) => name.endsWith('.js'));
    const maps = assets.filter((name) => name.endsWith('.js.map'));

    // The entry chunk, the map worker and the main app must all be mapped.
    for (const prefix of ['index-', 'maplibre-gl-worker-', 'mainApp-']) {
      const script = scripts.find((name) => name.startsWith(prefix));
      expect(script, `${prefix} chunk exists`).toBeDefined();
      expect(maps).toContain(`${script}.map`);
    }

    // Every sourceMappingURL reference must resolve to an existing map, and
    // no map may be orphaned from its script. Tiny re-export shims carry
    // neither a reference nor a map by design.
    for (const script of scripts) {
      const content = fs.readFileSync(
        path.join(stagingDir, 'assets', script),
        'utf8',
      );
      const reference = content.match(/\/\/# sourceMappingURL=([^\s]+)/)?.[1];
      if (reference) {
        expect(reference).toBe(`${script}.map`);
        expect(maps).toContain(reference);
      }
    }
    for (const map of maps) {
      expect(scripts).toContain(map.replace(/\.map$/, ''));
    }
  }, 240_000);

  it('resolves generated positions back to exact repository files and lines', () => {
    const assetsDir = path.join(stagingDir, 'assets');
    const isRepoSource = (source: string | null | undefined) =>
      !!source && source.includes('/src/') && !source.includes('node_modules');

    // Both the homepage entry and the lazily-loaded map app chunk must map a
    // generated position back to an exact repository file and line.
    for (const prefix of ['index-', 'mainApp-']) {
      const script = fs
        .readdirSync(assetsDir)
        .find((name) => name.startsWith(prefix) && name.endsWith('.js'))!;
      const map = JSON.parse(
        fs.readFileSync(path.join(assetsDir, `${script}.map`), 'utf8'),
      ) as ConstructorParameters<typeof TraceMap>[0];
      const tracer = new TraceMap(map);
      const scriptLines = fs
        .readFileSync(path.join(assetsDir, script), 'utf8')
        .split('\n');

      // The first lines of a minified bundle are unmapped; walk to a repo hit.
      let resolved: ReturnType<typeof originalPositionFor> | undefined;
      outer: for (let line = 1; line <= scriptLines.length; line++) {
        for (
          let column = 0;
          column < scriptLines[line - 1].length;
          column += 200
        ) {
          const position = originalPositionFor(tracer, { line, column });
          if (isRepoSource(position.source)) {
            resolved = position;
            break outer;
          }
        }
      }

      expect(
        resolved?.source,
        `${prefix} resolves to a repository source`,
      ).toBeDefined();
      expect(resolved?.line).toBeGreaterThan(0);
      // Map `sources` are relative to the map file's directory, so resolve
      // against the assets folder rather than assuming a fixed path depth.
      const sourceFile = path.resolve(assetsDir, resolved!.source!);
      expect(path.relative(repoRoot, sourceFile)).toMatch(/^src\//);
      expect(fs.existsSync(sourceFile)).toBe(true);
      const sourceLines = fs.readFileSync(sourceFile, 'utf8').split('\n');
      expect(sourceLines[resolved!.line! - 1]).toBeDefined();
    }
  });
});

describe('release workflow configuration', () => {
  const readWorkflow = (name: string) =>
    fs.readFileSync(path.join(repoRoot, '.github', 'workflows', name), 'utf8');

  it('build-and-deploy uploads via the release script before pushing the image', () => {
    const workflow = readWorkflow('build-and-deploy.yaml');
    expect(workflow).toContain('node scripts/sourcemapRelease.mjs');
    expect(workflow).not.toContain('posthog-cli sourcemap');
    expect(workflow).not.toContain('npm install -g @posthog/cli');
    expect(workflow.indexOf('Upload source maps to PostHog')).toBeLessThan(
      workflow.indexOf('Build and push Docker image'),
    );
  });

  it('skips the upload without an API key and never runs for a pull request', () => {
    const workflow = readWorkflow('build-and-deploy.yaml');
    const step = workflow.slice(
      workflow.indexOf('- name: Upload source maps to PostHog'),
      workflow.indexOf('- name: Build and push Docker image'),
    );
    const condition = step.match(/if:\s*(.+)/)?.[1] ?? '';
    // The secrets context is not allowed inside an `if`, so credential
    // gating happens in the shell rather than the expression.
    expect(condition).toContain("github.event_name != 'pull_request'");
    expect(condition).not.toContain('secrets.');
    expect(step).toContain('POSTHOG_CLI_PROJECT_ID: 102231');
    expect(step).toContain('if [ -z "$POSTHOG_CLI_API_KEY" ]');
    expect(step).toContain('exit 0');
  });

  it('create-preview never configures a PostHog upload', () => {
    const workflow = readWorkflow('create-preview.yaml');
    expect(workflow).not.toMatch(/posthog/i);
    expect(workflow).not.toContain('sourcemapRelease');
  });
});
