// The shape of every answer: { status, headers, body } with the body as JSON text.

const JSON_TYPE = 'application/json; charset=utf-8';

export function json(status, payload, headers = {}) {
  return { status, headers: { 'content-type': JSON_TYPE, ...headers }, body: JSON.stringify(payload) };
}

export function errorAnswer(status, message) {
  return json(status, { error: message });
}
