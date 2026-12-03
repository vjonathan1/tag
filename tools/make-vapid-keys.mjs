// Makes the key pair that signs your push notifications ("VAPID" keys). Run once:
//   node tools/make-vapid-keys.mjs
// • PUBLIC key  → paste into js/config.js as VAPID_PUBLIC_KEY (fine to be public).
// • PRIVATE key → paste into a GitHub secret named VAPID_PRIVATE_KEY. Don't save it in any file you upload.
// Making new keys later means everyone has to turn the daily brief off and on again.
import { generateKeyPairSync } from "node:crypto";

const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const pub = publicKey.export({ format: "jwk" });
const b64u = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const raw = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x, "base64url"), Buffer.from(pub.y, "base64url")]);

console.log("\nPUBLIC key (js/config.js → VAPID_PUBLIC_KEY):\n" + b64u(raw));
console.log("\nPRIVATE key (GitHub secret VAPID_PRIVATE_KEY, keep it secret):\n" + privateKey.export({ format: "jwk" }).d + "\n");
