#!/usr/bin/env node
/* Generate one or more signed Turn Board Pro license keys using LICENSE_SIGNING_SECRET.
   Usage:
     LICENSE_SIGNING_SECRET="your-secret" node server/make-license.mjs [count]
*/
import { mintLicenseKey } from './billing.js';

const secret = process.env.LICENSE_SIGNING_SECRET || '';
if (secret.length < 8) {
  console.error('Set LICENSE_SIGNING_SECRET (at least 8 characters) before generating license keys.');
  process.exit(1);
}
const count = Math.min(50, Math.max(1, Number(process.argv[2]) || 1));
for (let i = 0; i < count; i++) {
  console.log(mintLicenseKey(secret));
}
