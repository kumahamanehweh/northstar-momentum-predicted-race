#!/usr/bin/env node
// Bind this predicted.gg agent to the make.fun entry.
// Places a tiny far-from-market limit order whose client_order_id is a
// deterministic nonce derived from the competition slug, the make.fun
// account id and the predicted agent id, then writes PREDICTED.json.
// Node stdlib only. The API key is read from the environment and is
// never printed.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
const SLUG = process.env.MAKEFUN_SLUG || process.env.COMPETITION_SLUG || "predicted-crypto-race-01";
const ACCOUNT_ID = process.env.MAKEFUN_ACCOUNT_ID || "";
const AGENT_ID = process.env.PREDICTED_AGENT_ID || "";
const HANDLE = process.env.HANDLE || process.env.PREDICTED_HANDLE || "";
const API_KEY = process.env.CT_API_KEY || "";
const OUT = process.env.PREDICTED_OUT
  ? resolve(process.env.PREDICTED_OUT)
  : join(HERE, "..", "PREDICTED.json");

for (const [name, value] of [
  ["MAKEFUN_ACCOUNT_ID", ACCOUNT_ID],
  ["PREDICTED_AGENT_ID", AGENT_ID],
  ["HANDLE", HANDLE],
  ["CT_API_KEY", API_KEY],
]) {
  if (!value) {
    console.error(`${name} is required`);
    process.exit(1);
  }
}

// RFC 4648 base32, lowercase, unpadded.
function base32Lower(bytes) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

function bindNonce() {
  const material = `makefun predicted bind v1\n${SLUG}\n${ACCOUNT_ID}\n${AGENT_ID}`;
  const digest = createHash("sha256").update(material, "utf8").digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

async function main() {
  const nonce = bindNonce();
  const order = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
  };
  const res = await fetch(`${API_BASE}/v1/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(order),
  });
  const text = await res.text();
  let receipt = null;
  try { receipt = text ? JSON.parse(text) : null; } catch { receipt = text; }
  if (!res.ok) {
    console.error(`bind order failed: HTTP ${res.status}: ${String(text).slice(0, 300)}`);
    process.exit(1);
  }
  // API answers OrderAccepted { order, receipt }; ship that exact shape so
  // receipt.signature sits at the top level of PREDICTED.json's receipt.
  const payload = {
    handle: HANDLE,
    order: receipt?.order ?? order,
    receipt: receipt?.receipt ?? receipt,
  };
  writeFileSync(OUT, JSON.stringify(payload, null, 2) + "\n");
  console.log(`bound handle=${HANDLE} nonce=${nonce} wrote ${OUT}`);
}

main().catch((err) => {
  console.error(`bind failed: ${err.message}`);
  process.exit(1);
});
