import admin from 'firebase-admin';
import { createRequire } from 'module';

// Use createRequire for a more compatible way to import JSON files in ES modules.
const require = createRequire(import.meta.url);
const serviceAccount = require('./serviceAccountKey.json');

/**
 * Initializes the Firebase Admin SDK.
 * This must be called before any other Firebase operations.
 */
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

/**
 * Exports the initialized Firestore database instance and the admin object itself.
 */
const db = admin.firestore();
export { db, admin };

