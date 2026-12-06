#!/usr/bin/env node
// Thin bin dispatcher. ZERO static imports here — ESM hoists them before any
// guard runs, which would fire server-init side effects even for `init`.
// All real server logic lives in ./server-main.js, loaded via dynamic import
// only on the non-init path.
if (process.argv[2] === "init") {
  const { runInitWizard } = await import("./cli/init.js");
  await runInitWizard();
  process.exit(0);
} else if (process.argv[2] === "trace") {
  const { runTraceCli } = await import("./cli/trace.js");
  await runTraceCli(process.argv.slice(3));
} else if (process.argv[2] === "config") {
  const { runConfigCli } = await import("./cli/config.js");
  await runConfigCli(process.argv.slice(3));
  process.exit(process.exitCode ?? 0);
} else if (process.argv[2] === "models") {
  const { runModelsCli } = await import("./cli/models.js");
  process.exit(await runModelsCli(process.argv.slice(3)));
} else if (process.argv[2] === "info") {
  const { runInfoCli } = await import("./cli/info.js");
  process.exit(await runInfoCli(process.argv.slice(3)));
} else {
  // Provider lock: guard fetch BEFORE server-main's static imports run their side effects.
  // (A lock set only in .env is picked up later, by initializeServer in server-main.)
  if (process.env.TACHI_PROVIDER_LOCK?.trim()) {
    const { installEgressGuard } = await import("./utils/provider-lock.js");
    installEgressGuard();
  }
  await import("./server-main.js");
}
