// One-off migration: copy R2 objects stored as YYYY-MM-DD/UUID.ext to short
// keys and point the library at the new URLs. The old objects are kept, so
// links that were already shared keep working.
import { DatabaseSync } from 'node:sqlite';
import { CopyObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { shortId } from '../server.js';

const apply = process.argv.includes('--apply');
const env = process.env;
for (const key of ['R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'PUBLIC_BASE_URL', 'DATA_DIR']) {
  if (!env[key]) throw new Error(`Missing ${key}`);
}
const base = new URL(env.PUBLIC_BASE_URL);
if (base.protocol !== 'https:' || base.search || base.hash) throw new Error('PUBLIC_BASE_URL must be an HTTPS base URL');
const s3 = new S3Client({ endpoint: env.R2_ENDPOINT, region: 'auto', credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY } });
const db = new DatabaseSync(`${env.DATA_DIR.replace(/\/$/, '')}/library.sqlite`);
const rows = db.prepare('SELECT id, url FROM images WHERE url LIKE ? ORDER BY created').all(`${base.origin}/%`);
const legacy = /^\d{4}-\d{2}-\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|gif|webp)$/i;

let changed = 0;
let planned = 0;
for (const row of rows) {
  const key = decodeURIComponent(new URL(row.url).pathname.slice(1));
  if (!legacy.test(key)) continue;
  planned++;
  const extension = key.split('.').pop();
  let id = shortId();
  while (db.prepare('SELECT 1 FROM images WHERE id = ?').get(id)) id = shortId();
  const newKey = `${id}.${extension}`;
  const newUrl = `${base.href.replace(/\/$/, '')}/${newKey}`;
  console.log(`${apply ? 'copy' : 'plan'}: ${key} -> ${newKey}`);
  if (!apply) continue;
  await s3.send(new CopyObjectCommand({ Bucket: env.R2_BUCKET, Key: newKey, CopySource: `${env.R2_BUCKET}/${key}` }));
  const response = await fetch(newUrl, { method: 'HEAD' });
  if (!response.ok) throw new Error(`New URL is not readable (${response.status}): ${newUrl}`);
  db.prepare('UPDATE images SET id = ?, url = ? WHERE id = ?').run(id, newUrl, row.id);
  changed++;
}
db.close();
s3.destroy();
console.log(apply ? `Updated ${changed} image(s). Old URLs remain available.` : `Dry run: ${planned} image(s) would change. Re-run with --apply.`);
