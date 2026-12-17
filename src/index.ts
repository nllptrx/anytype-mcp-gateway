import { loadConfig } from "./config.js";
import { startGateway } from "./http/server.js";
import { ensureDir } from "./util.js";

const config = loadConfig();
await ensureDir(config.dataDir, 0o700);

const gateway = await startGateway(config);
console.log(
  `anytype-mcp-gateway listening on ${config.listen.host}:${gateway.port}`,
);
console.log(`MCP endpoint: ${config.publicBaseUrl}/mcp`);

const shutdown = async (signal: string) => {
  console.log(`received ${signal}, shutting down`);
  await gateway.close();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
