import { buildApp, defaultDeps } from './app.js';
import { seedDemo, seedPlatformDemo } from './seed.js';

const deps = defaultDeps();
const app = buildApp(deps);

if (deps.config.env !== 'production' && deps.config.eta.mode === 'mock' && process.env.SEED_DEMO !== 'false') {
  const { smeId } = await seedDemo(deps);
  await seedPlatformDemo(deps);
  app.log.info({ smeId }, 'Demo SME loaded: try GET /smes/%s/invoices', smeId);
}

app.listen({ port: deps.config.port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
