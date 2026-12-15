// Local dev server for the Recreate tool ONLY (does not start the Fanvue chatbot loop).
//   node scripts/recreate-dev.mjs   ->  http://localhost:3999/recreate.html
import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root); // so dotenv finds .env even when launched from another folder
const { mountRecreate } = await import('../src/recreate.js');
const { mountShop } = await import('../src/shop.js');
const { mountVariants } = await import('../src/variants.js');
const { mountDaily } = await import('../src/daily.js');
const { mountInsta } = await import('../src/insta.js');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(join(root, 'public')));
mountRecreate(app);
mountShop(app);
mountVariants(app);
mountDaily(app);
mountInsta(app);
const port = Number(process.env.RECREATE_DEV_PORT || 3999);
app.listen(port, () => console.log(`recreate dev server on http://localhost:${port}/recreate.html`));
