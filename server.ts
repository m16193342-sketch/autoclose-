import dns from 'node:dns';
import express from 'express';
import cors from 'cors';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // Ignored
}
import path from 'node:path';
import dotenv from 'dotenv';
import { BotDatabase } from './backend/database/db.js';
import { SmartBotWorker } from './backend/bot/botWorker.js';
import { createApiRouter } from './backend/routes/api.js';

dotenv.config();

async function listenWithFallback(
  app: express.Express,
  initialPort: number,
  host = '0.0.0.0',
  maxAttempts = 50
): Promise<number> {
  return new Promise((resolve, reject) => {
    let currentPort = initialPort;
    let attempts = 0;

    const tryListen = () => {
      const server = app.listen(currentPort, host);

      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : currentPort;
        resolve(boundPort);
      };

      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListening);
        if (err.code === 'EADDRINUSE' && attempts < maxAttempts) {
          const busyPort = currentPort;
          attempts += 1;
          currentPort = attempts === maxAttempts ? 0 : initialPort + attempts;
          console.warn(
            `[Delta Smart Trading Bot] Port ${busyPort} is busy (EADDRINUSE). Trying port ${currentPort === 0 ? 'auto' : currentPort}...`
          );
          tryListen();
        } else {
          reject(err);
        }
      };

      server.once('listening', onListening);
      server.once('error', onError);
    };

    tryListen();
  });
}

async function startServer() {
  const app = express();
  const preferredPort = Number(process.env.PORT) || 3000;

  app.use(cors());
  app.use(express.json());

  // Initialize Database & Worker
  const db = new BotDatabase();
  const worker = new SmartBotWorker(db);

  // API Routes FIRST
  const apiRouter = createApiRouter(worker);
  app.use('/api', apiRouter);

  // Health check
  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      exchange: 'Delta Exchange',
      timestamp: new Date().toISOString(),
      botStatus: worker.getStatus().botStatus,
    });
  });

  // Strict API Catch-All: Under NO circumstances should ANY /api request EVER fall through to Vite SPA html fallback!
  app.all('/api/*', (req, res) => {
    res.status(404).json({ error: `API route not found: ${req.method} ${req.originalUrl || req.url}` });
  });

  // Vite middleware for development vs static build in production
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const activePort = await listenWithFallback(app, preferredPort, '0.0.0.0');
  console.log(`[Delta Smart Trading Bot] Running on http://0.0.0.0:${activePort}`);
  // Auto-start worker after port is open and listening
  worker.start();
}

startServer().catch((err) => {
  console.error('[Delta Smart Trading Bot] Fatal server startup error:', err);
  process.exit(1);
});
