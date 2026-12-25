import 'dotenv/config';
import { createRelayDeskServer } from './server/app.ts';
import { resolveListenHost } from './server/config.ts';

const PORT = Number(process.env.PORT || 3000);
const HOST = resolveListenHost(process.env.HOST);

async function startServer() {
  const { server, close } = await createRelayDeskServer();

  server.listen(PORT, HOST, () => {
    console.log(`RelayDesk server running on http://localhost:${PORT}`);
  });

  const shutdown = async () => {
    await close();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err instanceof Error ? err.message : 'Unknown error');
  process.exit(1);
});
