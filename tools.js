import 'dotenv/config';
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

const ownerIds = new Set(
  (process.env.BOT_OWNER_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
);

const maxToolOutput = 20_000;

export const toolDefinitions = [
  {
    name: 'run-code',
    description:
      'Run a short JavaScript or Python snippet in a network-disabled, resource-limited Docker container. Available only to configured bot owners.',
    parameters: {
      type: 'object',
      properties: {
        language: { type: 'string', enum: ['javascript', 'python'] },
        code: { type: 'string', description: 'Code to execute, up to 20,000 characters.' }
      },
      required: ['language', 'code'],
      additionalProperties: false
    }
  },
  {
    name: 'web-scrape',
    description:
      'Fetch a public HTTP(S) page and return readable text. Redirects and private-network destinations are blocked.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public HTTP or HTTPS URL.' }
      },
      required: ['url'],
      additionalProperties: false
    }
  }
];

function isPrivateAddress(address) {
  if (isIP(address) === 4) {
    const octets = address.split('.').map(Number);
    const [a, b] = octets;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }

  const normalized = address.toLowerCase();
  if (normalized.startsWith('::ffff:')) {
    return isPrivateAddress(normalized.slice(7));
  }
  return (
    normalized === '::' ||
    normalized === '::1' ||
    normalized.startsWith('fc') ||
    normalized.startsWith('fd') ||
    /^fe[89ab]/.test(normalized) ||
    normalized.startsWith('ff')
  );
}

function validateUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('The URL is invalid.');
  }

  const hostname = url.hostname.toLowerCase();
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new Error('Only public HTTP(S) URLs without credentials are allowed.');
  }
  return url;
}

async function requestPage(url, redirects = 0) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await lookup(url.hostname, { all: true, verbatim: true });

  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error('The URL resolves to a private or reserved network address.');
  }

  const request = url.protocol === 'https:' ? https.request : http.request;
  const pinnedLookup = (_hostname, options, callback) => {
    const chosen = addresses.find((item) => !options.family || item.family === options.family);
    if (!chosen) return callback(new Error('No matching public address.'));
    if (options.all) return callback(null, [chosen]);
    callback(null, chosen.address, chosen.family);
  };

  const response = await new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        lookup: pinnedLookup,
        headers: { 'User-Agent': 'MK-Bot/1.0 (page text fetcher)', Accept: 'text/html,text/plain,*/*;q=0.5' },
        timeout: 10_000
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 1_000_000) {
            res.destroy(new Error('Page exceeded the 1 MB response limit.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            location: res.headers.location,
            contentType: res.headers['content-type'] || '',
            body: Buffer.concat(chunks).toString('utf8')
          })
        );
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('Page request timed out.')));
    req.on('error', reject);
    req.end();
  });

  if ([301, 302, 303, 307, 308].includes(response.status) && response.location) {
    if (redirects >= 3) throw new Error('Too many redirects.');
    return requestPage(validateUrl(new URL(response.location, url).href), redirects + 1);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Page request returned HTTP ${response.status}.`);
  }
  return response;
}

function readableText(html) {
  return html
    .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .trim()
    .slice(0, maxToolOutput);
}

function runCode({ language, code }, userId) {
  if (!ownerIds.has(userId)) {
    throw new Error('run-code is restricted to users listed in BOT_OWNER_IDS.');
  }
  if (!['javascript', 'python'].includes(language) || typeof code !== 'string') {
    throw new Error('Provide language "javascript" or "python" and a code string.');
  }
  if (code.length > 20_000) throw new Error('Code exceeds the 20,000 character limit.');

  const image = language === 'python' ? 'python:3.13-alpine' : 'node:24-alpine';
  const interpreter = language === 'python' ? 'python' : 'node';
  const containerName = `mk-bot-${randomUUID()}`;
  const args = [
    'run', '--rm', '-i', '--name', containerName, '--network', 'none', '--read-only',
    '--memory', '128m', '--cpus', '0.5', '--pids-limit', '64',
    '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL',
    '--user', '65534:65534', '--tmpfs', '/tmp:rw,nosuid,size=16m',
    image, interpreter, '-'
  ];

  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let containerStopped = false;
    const stopContainer = () => {
      if (containerStopped) return;
      containerStopped = true;
      const cleanup = spawn('docker', ['kill', containerName], { stdio: 'ignore' });
      cleanup.on('error', () => {});
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      stopContainer();
    }, 10_000);

    const capture = (current, chunk) => {
      const next = current + chunk.toString('utf8');
      if (next.length > maxToolOutput) {
        child.kill('SIGKILL');
        stopContainer();
      }
      return next.slice(0, maxToolOutput);
    };
    child.stdout.on('data', (chunk) => { stdout = capture(stdout, chunk); });
    child.stderr.on('data', (chunk) => { stderr = capture(stderr, chunk); });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`Could not start Docker: ${error.message}`));
    });
    child.on('close', (codeValue) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error('Code execution timed out after 10 seconds.'));
      const suffix = codeValue === 0 ? '' : `\n(exit code ${codeValue})`;
      resolve(`${stdout}${stderr ? `\nSTDERR:\n${stderr}` : ''}${suffix}`.trim() || '(no output)');
    });
    child.stdin.on('error', () => {});
    child.stdin.end(code);
  });
}

export async function executeTool(name, argumentsValue, { userId } = {}) {
  try {
    if (name === 'run-code') return await runCode(argumentsValue, userId);
    if (name === 'web-scrape') {
      const page = await requestPage(validateUrl(argumentsValue?.url));
      const text = readableText(page.body);
      return text || `The page returned no readable text (${page.contentType}).`;
    }
    return `Unknown tool "${name}".`;
  } catch (error) {
    return `Tool error: ${error.message}`;
  }
}
