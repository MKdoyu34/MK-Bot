import { readFile } from 'node:fs/promises';
import { puter } from './puter-client.js';
import { chatModel } from './config.js';
import { executeTool, toolDefinitions } from './tools.js';

const systemTemplate = await readFile(
  new URL('./mk-bot.instructions.md', import.meta.url),
  'utf8'
);

function responseText(response) {
  if (typeof response === 'string') return response;

  const content = response?.message?.content ?? response?.text;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }

  throw new Error('Puter returned an unsupported chat response.');
}

function parseToolCall(text) {
  const candidate = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  if (!candidate.startsWith('{')) return null;

  try {
    const parsed = JSON.parse(candidate);
    if (typeof parsed.tool === 'string' && parsed.arguments) return parsed;
  } catch {
    return null;
  }
  return null;
}

export async function chat({ prompt, history = [], userId }) {
  const definitions = toolDefinitions
    .map(({ name, description, parameters }) =>
      JSON.stringify({ name, description, parameters })
    )
    .join('\n');
  const system = systemTemplate.replace('{{TOOL_DEFINITIONS}}', definitions);
  let transcript = [
    `System instructions:\n${system}`,
    ...history.map(({ role, content }) => `${role}: ${content}`),
    `user: ${prompt}`,
    'assistant:'
  ].join('\n\n');

  for (let step = 0; step < 5; step += 1) {
    const response = await puter.ai.chat(transcript, { model: chatModel });
    const text = responseText(response).trim();
    const call = parseToolCall(text);

    if (!call) return text || 'I could not produce a response.';
    const result = await executeTool(call.tool, call.arguments, { userId });
    transcript += `\n${text}\nTool result (${call.tool}):\n${result}\nassistant:`;
  }

  return 'I reached the 5-step tool limit. The last tool result is included above; please ask me to continue if needed.';
}
