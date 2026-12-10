// Source map release pipeline for PostHog.
//
// The deployable `dist/` (the output of `npm run build`) never contains source
// maps or mapping references. This script rebuilds the same bundles with maps
// enabled into an isolated staging directory, lets the PostHog CLI inject the
// chunk IDs that tie runtime errors to the uploaded symbol sets, and uploads
// the map/script pairs. The upload runs with `--delete-after`, so once PostHog
// accepts the maps they are deleted from staging and the `sourceMappingURL`
// comments are stripped while the injected chunk IDs stay in the scripts; that
// map-free, marker-bearing staging build is then promoted over `dist/`, which
// is the directory the Docker image copies.
//
// Consequences relied on by the release workflow:
//   - staging is wiped before every build, so only this release's maps are
//     uploaded (a previous build's unique maps can never be mixed in);
//   - any failed or rejected upload makes the process exit non-zero before
//     promotion, so neither the image push nor a deployment update can run;
//   - without a configured API key the caller skips this script entirely, so
//     unconfigured previews ship the plain map-free build and make zero
//     upload requests.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const defaultStagingDir = path.join(repoRoot, 'dist-sourcemaps');
const defaultDeployDir = path.join(repoRoot, 'dist');

export function resolveViteBin(root = repoRoot) {
  return path.join(root, 'node_modules', '.bin', 'vite');
}

export function resolvePosthogCli(root = repoRoot) {
  if (process.env.POSTHOG_CLI_BIN) return process.env.POSTHOG_CLI_BIN;
  const localBin = path.join(root, 'node_modules', '.bin', 'posthog-cli');
  return fs.existsSync(localBin) ? localBin : 'posthog-cli';
}

// Spawns a child process and resolves with its exit code. Async rather than
// spawnSync so callers running inside an event loop (the test runner's mock
// API server) keep responding while the child runs.
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      stdio: 'inherit',
      env: process.env,
      ...options,
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(code);
        return;
      }
      const error = new Error(
        `${command} ${args.join(' ')} failed with exit code ${code}`,
      );
      error.exitCode = code;
      reject(error);
    });
  });
}

// Rebuilds the bundles with source maps into `outDir`, which is wiped first so
// maps from an older build can never linger and get uploaded alongside this
// release's maps. `--bypass-lock` lets independent staging builds (e.g.
// parallel test workers, each with its own outDir) run without Vite's
// per-project command lock.
export async function buildSourcemaps({
  outDir = defaultStagingDir,
  viteBin = resolveViteBin(),
  env = process.env,
} = {}) {
  fs.rmSync(outDir, { recursive: true, force: true });
  await run(
    viteBin,
    ['build', '--bypass-lock', '--outDir', outDir, '--emptyOutDir'],
    {
      env: { ...env, NORGESKART_SOURCEMAPS: 'true' },
    },
  );
  return outDir;
}

// Injects the PostHog chunk IDs, then uploads the symbol sets and deletes the
// maps from `directory` afterwards. The scripts keep their injected chunk IDs
// (and the runtime snippet that reports them), but lose every source map file
// and every `sourceMappingURL` reference. Either step failing rejects the
// whole release before anything is promoted into the deployable directory.
export async function uploadSourcemaps(
  directory,
  { cli = resolvePosthogCli(), env = process.env } = {},
) {
  await run(cli, ['sourcemap', 'inject', '--directory', directory], { env });
  await run(
    cli,
    ['sourcemap', 'upload', '--directory', directory, '--delete-after'],
    { env },
  );
}

// Replaces the deployable directory with the map-free, chunk-id-bearing
// staging build. Only called after a fully accepted upload.
export function promoteToDeployable(
  stagingDir = defaultStagingDir,
  deployDir = defaultDeployDir,
) {
  fs.rmSync(deployDir, { recursive: true, force: true });
  fs.renameSync(stagingDir, deployDir);
  return deployDir;
}

export async function runRelease(options = {}) {
  const stagingDir = options.stagingDir ?? defaultStagingDir;
  const deployDir = options.deployDir ?? defaultDeployDir;
  await buildSourcemaps({ ...options, outDir: stagingDir });
  await uploadSourcemaps(stagingDir, options);
  promoteToDeployable(stagingDir, deployDir);
  return deployDir;
}

const invokedDirectly =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  runRelease().catch((error) => {
    console.error(`[sourcemap-release] ${error.message}`);
    process.exit(1);
  });
}
