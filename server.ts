import dns from 'node:dns';
import http from 'node:http';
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

function resolvePreferredPort(): number {
  const portArgIdx = process.argv.findIndex((a) => a === '--port' || a === '-p');
  if (portArgIdx !== -1 && process.argv[portArgIdx + 1]) {
    const parsed = Number(process.argv[portArgIdx + 1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const eqArg = process.argv.find((a) => a.startsWith('--port='));
  if (eqArg) {
    const parsed = Number(eqArg.split('=')[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const envPort = Number(process.env.PORT);
  const defaultAppPort = Number(process.env.DEFAULT_APP_PORT) || 3000;
  // Ignore container reverse-proxy nginx PORT=8080 in dev so Vite/Express always binds port 3000
  if (process.env.NODE_ENV !== 'production' && envPort === 8080) {
    return defaultAppPort;
  }
  return Number.isFinite(envPort) && envPort > 0 ? envPort : defaultAppPort;
}

async function listenWithPortRetry(
  app: express.Express,
  targetPort: number,
  host = '0.0.0.0',
  maxSamePortRetries = 25,
  retryDelayMs = 200
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    let retries = 0;

    const tryListen = () => {
      const server = app.listen(targetPort, host);

      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : targetPort;
        resolve({ server, port: boundPort });
      };

      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListening);
        if (err.code === 'EADDRINUSE' && retries < maxSamePortRetries) {
          retries += 1;
          if (retries === 1 || retries % 5 === 0) {
            console.warn(
              `[Delta Smart Trading Bot] Port ${targetPort} is busy (EADDRINUSE). Retrying (${retries}/${maxSamePortRetries})...`
            );
          }
          setTimeout(tryListen, retryDelayMs);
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
  const preferredPort = resolvePreferredPort();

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

  let viteInstance: Awaited<ReturnType<typeof import('vite')['createServer']>> | null = null;

  // Vite middleware for development vs static build in production
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const viteReadyPromise = createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: process.env.DISABLE_HMR === 'true' ? null : undefined,
      },
      appType: 'spa',
    }).then((vite) => {
      viteInstance = vite;
      return vite;
    });

    app.use(async (req, res, next) => {
      try {
        const vite = viteInstance || (await viteReadyPromise);
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const { server: httpServer, port: activePort } = await listenWithPortRetry(app, preferredPort, '0.0.0.0');
  console.log(`[Delta Smart Trading Bot] Running on http://0.0.0.0:${activePort}`);

  const shutdown = async () => {
    worker.halt();
    httpServer.close(() => {});
    if (viteInstance) {
      await viteInstance.close().catch(() => {});
    }
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  // Auto-start worker after port is open and listening
  worker.start();
}

startServer().catch((err) => {
  console.error('[Delta Smart Trading Bot] Fatal server startup error:', err);
  process.exit(1);
});
