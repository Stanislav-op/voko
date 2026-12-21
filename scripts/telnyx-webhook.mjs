// Points the Call Control app's webhooks at a temporary dev address. Only replaces a blank or
// trycloudflare.com address, never a real server's.
// https://developers.telnyx.com/api-reference/call-control-applications/update-a-call-control-application
const base = process.argv[2];
const id = process.env.TELNYX_CALL_CONTROL_APP_ID;
const key = process.env.TELNYX_API_KEY;
if (!base || !id || !key) {
  console.error('Usage: node scripts/telnyx-webhook.mjs https://<address>, with the Telnyx settings in .env');
  process.exit(1);
}

const api = process.env.TELNYX_API_BASE ?? 'https://api.telnyx.com/v2';
const url = `${api}/call_control_applications/${encodeURIComponent(id)}`;
const headers = {
  Authorization: `Bearer ${key}`,
  Accept: 'application/json',
  'Content-Type': 'application/json',
};
const call = async (method, body) => {
  const res = await fetch(url, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.data) {
    console.error(`Telnyx answered ${res.status}: ${JSON.stringify(json.errors ?? json)}`);
    process.exit(1);
  }
  return json.data;
};

const webhook = `${base}/api/webhooks/telnyx`;
const before = await call('GET');
const current = before.webhook_event_url ?? '';
if (current === webhook) {
  console.log('Telnyx already sends call events to this address.');
  process.exit(0);
}
if (current && !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com\//.test(current)) {
  console.error(
    `The Call Control application sends call events to ${current}; not changing a real server's address. Use a separate Call Control application for development.`,
  );
  process.exit(1);
}
const after = await call('PATCH', { application_name: before.application_name, webhook_event_url: webhook });
if (after.webhook_event_url !== webhook) {
  console.error('Telnyx did not take the new address.');
  process.exit(1);
}
console.log(`Telnyx now sends call events to ${webhook}.`);
