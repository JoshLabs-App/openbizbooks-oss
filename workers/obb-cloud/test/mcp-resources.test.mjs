import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MCP_RESOURCES, MCP_PROMPTS, promptMessages } from '../src/mcp_resources.js';

test('resources/prompts listed with honest prompt text', () => {
  assert.equal(MCP_RESOURCES.length, 3);
  assert.ok(MCP_PROMPTS.some((p) => p.name === 'month_end_check'));
  const msg = promptMessages('record_receipt', {});
  assert.match(msg[0].content.text, /upload_file/);
  assert.match(msg[0].content.text, /not posted/);
  assert.equal(promptMessages('nope', {}), null);
});
