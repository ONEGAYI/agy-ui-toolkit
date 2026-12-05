import { McpServer } from './mcp/server.mjs';
import { toolkitTools } from './mcp/tools.mjs';
import { createToolkitRuntime, stderrLogger } from './runtime.mjs';

async function main() {
  const runtime = await createToolkitRuntime();
  const server = new McpServer({ tools: toolkitTools(runtime), logger: stderrLogger });
  const stop = () => server.stop();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  runtime.supervisor.start();
  try {
    await server.serve();
  } finally {
    await runtime.supervisor.stop();
    runtime.modelResolver?.dispose();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

main().catch((error) => {
  stderrLogger.warn('MCP 进程退出：' + (error.code ?? error.message));
  process.exitCode = 1;
});
