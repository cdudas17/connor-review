import { loadEnvFile } from './lib/loadEnvFile.js';
const envLoad = loadEnvFile();

import { buildServer, RUNNER_PORT } from './index.js';
import { abortAllWorkJobs, defaultJobsDir, enableWorkJobPersistence, removeStaleWorktreeDirs } from './lib/workJobs.js';

// Work runner: owns work jobs and issue drafts. Run without `tsx watch` so editing the hub
// never restarts it; `npm run runner:restart` picks up changes to the runner's own code.
enableWorkJobPersistence();
// Startup only (not in buildServer): tests must never delete a live runner's worktrees.
removeStaleWorktreeDirs();
const app = await buildServer('runner');
await app.listen({ port: RUNNER_PORT, host: '127.0.0.1' });
if (envLoad) app.log.warn(`[runner] loaded ${envLoad.loaded.length} var(s) from ${envLoad.source}`);
app.log.warn(`[runner] listening on ${RUNNER_PORT}; jobs saved in ${defaultJobsDir()}`);

// scripts/run-runner.sh starts the runner again only after this exit code.
const RESTART_EXIT_CODE = 75;

let shuttingDown = false;
const shutdown = (signal: NodeJS.Signals, code = 0) => {
  if (shuttingDown) { process.exit(code); return; }
  shuttingDown = true;
  app.log.warn(`[runner] received ${signal}, shutting down`);
  // Give aborted jobs a moment to kill claude and remove their worktrees;
  // anything left over is pruned on the next start.
  const grace = new Promise<void>((r) => setTimeout(r, 1500).unref());
  Promise.race([abortAllWorkJobs(), grace])
    .finally(() => app.close())
    .finally(() => process.exit(code));
  setTimeout(() => process.exit(code), 2000).unref();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGUSR2', () => shutdown('SIGUSR2', RESTART_EXIT_CODE));
