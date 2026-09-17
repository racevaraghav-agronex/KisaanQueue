import express from 'express';
import path from 'path';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import { connectToDatabase, dbStatus } from './server/db.ts';
import { createExpressApp } from './server/app.ts';

// Load environment variables from .env
dotenv.config();

async function startServer() {
  const app = createExpressApp();
  const PORT = 3000;

  // Connect to database before starting Express server
  console.log('🔄 [Startup] Initializing database layer...');
  try {
    await connectToDatabase();
  } catch (err: any) {
    console.log('[Startup] Database initialization notice:', err.message);
  }

  // Vite middleware for development vs static build in production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Bind server on port 3000 and 0.0.0.0 for container routing
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`🌾 Kisan Queue MERN Server running at http://0.0.0.0:${PORT}`);
    console.log(`📊 DB Mode: ${dbStatus.type.toUpperCase()} (Connected: ${dbStatus.connected})`);
    if (!dbStatus.connected && dbStatus.error) {
      console.warn(`⚠️ Warning: MongoDB is not connected: ${dbStatus.error}`);
    }
  });

  // Handle server errors to prevent unhandled 'error' event crashes (such as listen EADDRINUSE)
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`❌ [Server Error] Port ${PORT} is already in use.`);
    } else {
      console.error('❌ [Server Error]:', err);
    }
  });

  // Clean shutdown handlers to release port 3000 on process termination
  const shutdown = () => {
    server.close(() => {
      process.exit(0);
    });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

// Global safety error listeners to prevent uncaught process exit
process.on('unhandledRejection', (reason) => {
  console.error('[Unhandled Rejection]:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception]:', err);
});

startServer().catch((err) => {
  console.error('Fatal error starting server:', err);
  process.exit(1);
});
