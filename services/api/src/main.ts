import { buildApp } from './app.js';
import { createDeps } from './deps.js';
import { seedDevPersonas } from './dev-personas.js';
import { seedDemo } from './seed.js';

const deps = await createDeps();
const app = buildApp(deps);

if (deps.config.env !== 'production' && deps.config.eta.mode === 'mock' && process.env.SEED_DEMO !== 'false') {
  const { smeId } = await seedDemo(deps);
  if (deps.config.auth.mode === 'dev') await seedDevPersonas(deps, smeId);
  app.log.info({ smeId }, 'Demo SME loaded: try GET /smes/%s/invoices', smeId);
}

const shutdown = async () => { await app.close(); await deps.close(); process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

app.listen({ port: deps.config.port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
