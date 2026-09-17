import express from 'express';
import dotenv from 'dotenv';
import { connectToDatabase, dbStatus } from './db.ts';
import authRoutes from './routes/auth.ts';
import tokenRoutes from './routes/tokens.ts';
import adminRoutes from './routes/admin.ts';
import inventoryRoutes from './routes/inventory.ts';
import slotsRoutes from './routes/slots.ts';
import procurementRoutes from './routes/procurement.ts';
import notificationRoutes from './routes/notifications.ts';
import aiRoutes from './routes/ai.ts';
import analyticsRoutes from './routes/analytics.ts';

// Load environment variables
dotenv.config();

export function createExpressApp(): express.Express {
  const app = express();

  // Normalize Netlify Functions path prefix if incoming request has /.netlify/functions/api
  app.use((req, _res, next) => {
    if (req.url.startsWith('/.netlify/functions/api')) {
      req.url = req.url.replace(/^\/\.netlify\/functions\/api/, '/api');
      if (!req.url.startsWith('/api')) {
        req.url = '/api' + req.url;
      }
    }
    next();
  });

  // Security Headers Middleware
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Middleware for JSON body parsing with size limit
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // Handle JSON parsing syntax errors returning JSON instead of HTML
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof SyntaxError && 'status' in err && (err as any).status === 400) {
      res.setHeader('Content-Type', 'application/json');
      res.status(400).json({ error: 'Invalid JSON payload in request body' });
      return;
    }
    next(err);
  });

  // Ensure all /api responses default to Content-Type: application/json
  app.use('/api', (_req, res, next) => {
    res.setHeader('Content-Type', 'application/json');
    next();
  });

  // Database Connection check / lazy connection for serverless invocations
  app.use(async (_req, _res, next) => {
    try {
      await connectToDatabase();
    } catch (err: any) {
      console.log('[DB Middleware] notice:', err?.message || err);
    }
    next();
  });

  // Health check endpoint
  app.get('/api/health', (_req, res) => {
    res.json({
      status: dbStatus.connected ? 'ok' : 'database_error',
      service: 'Kisan Queue API',
      database: dbStatus,
      timestamp: new Date().toISOString()
    });
  });

  // Direct shortcuts for convenience
  app.get('/api/services', (req, res, next) => {
    req.url = '/services';
    tokenRoutes(req, res, next);
  });
  app.get('/api/live-queue', (req, res, next) => {
    req.url = '/live-queue';
    tokenRoutes(req, res, next);
  });

  // API Routes
  app.use('/api/auth', authRoutes);
  app.use('/api/tokens', tokenRoutes);
  app.use('/api/admin', analyticsRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/inventory', inventoryRoutes);
  app.use('/api/slots', slotsRoutes);
  app.use('/api/bookings', slotsRoutes);
  app.use('/api/procurement', procurementRoutes);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api/ai', aiRoutes);
  app.use('/api', slotsRoutes);

  // Analytics and Complaints alias routes for direct /api/analytics and /api/complaints access
  app.use('/api/analytics', (req, res, next) => {
    if (req.url === '' || req.url === '/') {
      req.url = '/analytics/overview';
    }
    analyticsRoutes(req, res, next);
  });

  app.use('/api/complaints', (req, res, next) => {
    if (req.url === '' || req.url === '/') {
      req.url = '/complaints';
    } else {
      req.url = '/complaints' + req.url;
    }
    analyticsRoutes(req, res, next);
  });

  // Catch-all for undefined /api/* routes so they NEVER fall through to HTML
  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  // Global error handler for /api to guarantee JSON responses
  app.use('/api', (err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('❌ API Error:', err);
    res.setHeader('Content-Type', 'application/json');

    if (err.name === 'MongooseError' || err.name === 'MongoNetworkError' || (err.message && err.message.includes('buffering timed out'))) {
      console.warn('[Database Error Fallback]:', err.message);
      if (req.method === 'GET') {
        return res.json(req.path.endsWith('s') || req.path.endsWith('s/') ? [] : {});
      }
      return res.status(503).json({ error: 'Service temporarily unavailable (database offline)' });
    }

    const statusCode = typeof err.status === 'number' ? err.status : 500;
    res.status(statusCode).json({
      error: err.message || 'Internal server error'
    });
  });

  return app;
}

export const app = createExpressApp();
