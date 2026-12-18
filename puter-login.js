import 'dotenv/config';
import { getAuthToken } from '@heyputer/puter.js/src/init.cjs';

const authToken = process.env.PUTER_AUTH_TOKEN || await getAuthToken();
if (!authToken) throw new Error('Puter did not return an authentication token.');

process.env.PUTER_AUTH_TOKEN = authToken;
await import('./index.js');
