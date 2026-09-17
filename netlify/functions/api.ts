import serverless from 'serverless-http';
import { app } from '../../server/app.ts';
import { connectToDatabase } from '../../server/db.ts';

const serverlessHandler = serverless(app);

export const handler = async (event: any, context: any) => {
  // Instruct AWS Lambda / Netlify to return immediately without waiting for empty event loop
  // This is critical for MongoDB connection pool persistence across serverless invocations
  if (context) {
    context.callbackWaitsForEmptyEventLoop = false;
  }

  // Ensure database connection is active or in-flight
  try {
    await connectToDatabase();
  } catch (err: any) {
    console.error('[Netlify Function DB Error]:', err?.message || err);
  }

  // Normalize path if invoked via Netlify functions rewrite or direct URL
  if (event && event.path) {
    if (event.path.startsWith('/.netlify/functions/api')) {
      event.path = event.path.replace(/^\/\.netlify\/functions\/api/, '/api');
      if (!event.path.startsWith('/api')) {
        event.path = '/api' + event.path;
      }
    }
  }

  return serverlessHandler(event, context);
};
