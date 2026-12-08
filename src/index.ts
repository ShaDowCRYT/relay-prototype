import { createApp } from "./api/app.js";
import { loadConfig } from "./lib/config.js";
import { logger } from "./lib/logger.js";

function main(): void {
  let config;
  try {
    // loadConfig runs the startup guard. If a URL points at another
    // project's port, it throws and Relay stops here, before any connection.
    config = loadConfig();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown startup error";
    logger.error("Relay stopped at startup", { reason: message });
    process.exit(1);
  }

  const app = createApp();
  app.listen(config.PORT, () => {
    logger.info("Relay API listening", { port: config.PORT });
  });
}

main();
