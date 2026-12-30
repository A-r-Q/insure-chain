import express from 'express';
import cors from 'cors';
import { env } from './config/env';
import { closeDb, getDb } from './db/database';
import { seedDemoData } from './db/seed';
import { fabricEventBroadcaster } from './fabric/eventListener';
import { gatewayPool } from './fabric/gatewayPool';
import systemRoutes from './routes/systemRoutes';
import hospitalRoutes from './routes/hospitalRoutes';
import patientRoutes from './routes/patientRoutes';
import insurerRoutes from './routes/insurerRoutes';
import regulatorRoutes from './routes/regulatorRoutes';

export function createApp() {
  getDb();
  seedDemoData();

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '10mb' }));

  app.use('/api/system', systemRoutes);
  app.use('/api/hospital', hospitalRoutes);
  app.use('/api/patient', patientRoutes);
  app.use('/api/insurer', insurerRoutes);
  app.use('/api/regulator', regulatorRoutes);

  app.use((_req, res) => {
    res.status(404).json({ code: 40400, errorCode: 'ERR_NOT_FOUND', message: 'API route not found', data: null });
  });

  return app;
}

if (require.main === module) {
  const app = createApp();
  const server = app.listen(env.port, () => {
    console.log(`[InsureChain Backend] Listening on http://localhost:${env.port}`);
    console.log(`[InsureChain Backend] Fabric channel=${env.fabricChannel}, chaincode=${env.fabricChaincode}`);
    fabricEventBroadcaster.start();
  });

  const shutdown = () => {
    console.log('[InsureChain Backend] Shutting down...');
    fabricEventBroadcaster.stop();
    server.close(() => {
      gatewayPool.closeAll();
      closeDb();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
