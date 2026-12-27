import { buildApp } from './app';
import { loadConfig } from './config';

const server = await buildApp(loadConfig());
await server.start();

let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 8000).unref();
    server.stop().then(() => process.exit(0), () => process.exit(1));
  });
}
