import 'dotenv/config';
import { init } from '@heyputer/puter.js/src/init.cjs';

const authToken = process.env.PUTER_AUTH_TOKEN;
if (!authToken) {
  throw new Error('Puter is not authenticated. Start the bot with `npm start` to sign in.');
}

export const puter = init(authToken);
