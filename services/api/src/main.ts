import { buildApp, defaultDeps } from './app.js';
import { resetDemo, seedDemo } from './seed.js';

const deps = defaultDeps();

// Demo data is fictional and lives only in memory. It loads in development by
// default, and in a production build only when DEMO_MODE=true (the investor demo).
const demo = deps.config.eta.mode === 'mock'
  && (process.env.DEMO_MODE === 'true' || (deps.config.env !== 'production' && process.env.SEED_DEMO !== 'false'));
if (demo) deps.resetDemo = () => resetDemo(deps);

const app = buildApp(deps);

if (demo) {
  const { smeId } = await seedDemo(deps, { withSupplier: true });
  app.log.info({ smeId }, 'Demo SME loaded: try GET /smes/%s/invoices', smeId);
}

app.listen({ port: deps.config.port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
