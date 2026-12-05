import { pathToFileURL } from "node:url";
import { loadConfig } from "./config/env.js";
import { createApplication } from "./app.js";

/**
 * Process entrypoint: loads configuration, wires SIGINT/SIGTERM graceful shutdown,
 * and starts the application when executed directly as a CLI script.
 */
export async function main(): Promise<void> {
  const app = createApplication(loadConfig());
  let shuttingDown = false;

  // Coalesce repeated signals so stop() only runs once.
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`Received ${signal}; shutting down`);
    await app.stop();
  }

  process.once("SIGINT", () => void shutdown("SIGINT").catch((error: unknown) => {
    console.error("Shutdown failed", error);
    process.exitCode = 1;
  }));
  process.once("SIGTERM", () => void shutdown("SIGTERM").catch((error: unknown) => {
    console.error("Shutdown failed", error);
    process.exitCode = 1;
  }));

  await app.start();
}

// Guard auto-start so importing main() in tests does not launch the service.
const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  await main();
}
