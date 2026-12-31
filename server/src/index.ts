import { buildApp } from './app.ts';
import { ensureAdmin } from './bootstrap.ts';
import { config } from './config.ts';
import { migrate, pool } from './db.ts';
import { startInventory } from './inventory.ts';
import { startJobs } from './jobs.ts';
import { secureStart } from './security.ts';

await migrate();
await secureStart();
await ensureAdmin();
const app = await buildApp();
await app.listen({ port: config.port, host: config.host });
console.log(`服务已启动：http://localhost:${config.port}`);
const stopJobs = startJobs();
const stopInventory = startInventory();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    stopJobs();
    stopInventory();
    await app.close();
    await pool.end();
    process.exit(0);
  });
}
