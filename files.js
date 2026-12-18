import { inflateRawSync, gunzipSync } from 'node:zlib';
import { spawn } from 'node:child_process';

const maxDownload = 10 * 1024 * 1024;
const maxExtracted = 50_000;
const textExtensions = /\.(?:txt|md|markdown|json|ya?ml|xml|html?|css|js|jsx|ts|tsx|py|rb|go|rs|java|c|h|cpp|sh|sql|log|csv|toml|ini)$/i;
const imageExtensions = /\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i;
const audioExtensions = /\.(?:mp3|wav|ogg|oga|opus|flac|m4a|aac|wma)$/i;
const videoExtensions = /\.(?:mp4|mov|webm|mkv|avi|mpeg|mpg|m4v)$/i;

async function download(attachment) {
  const response = await fetch(attachment.url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Attachment download returned HTTP ${response.status}.`);
  const declaredSize = Number(response.headers.get('content-length'));
  if (declaredSize > maxDownload) throw new Error('Attachment exceeds the 10 MB read limit.');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Attachment response had no readable body.');
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxDownload) {
      await reader.cancel();
      throw new Error('Attachment exceeds the 10 MB read limit.');
    }
    chunks.push(Buffer.from(value));
  }
  return {
    data: Buffer.concat(chunks, size),
    contentType: response.headers.get('content-type') || attachment.contentType || ''
  };
}

function decodePdf(buffer) {
  const source = buffer.toString('latin1');
  const strings = [];
  for (const match of source.matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj|\[((?:.|\n)*?)\]\s*TJ/g)) {
    const text = match[1] ?? [...match[2].matchAll(/\(((?:\\.|[^\\)])*)\)/g)]
      .map((part) => part[1])
      .join('');
    strings.push(text
      .replace(/\\([\\()])/g, '$1')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\n')
      .replace(/\\t/g, '\t'));
  }
  return strings.join(' ').replace(/\s+/g, ' ').slice(0, maxExtracted);
}

function readZip(buffer) {
  let eocd = -1;
  const searchStart = Math.max(0, buffer.length - 65_557);
  for (let i = buffer.length - 22; i >= searchStart; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return 'Could not read the ZIP directory.';

  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  let totalText = 0;
  for (let index = 0; index < count && index < 500; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    entries.push(name);

    if (textExtensions.test(name) && totalText < maxExtracted) {
      const dataOffset = localOffset + 30 +
        buffer.readUInt16LE(localOffset + 26) +
        buffer.readUInt16LE(localOffset + 28);
      const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);
      try {
        const text = method === 0
          ? compressed.toString('utf8')
          : method === 8
            ? inflateRawSync(compressed, { maxOutputLength: maxExtracted - totalText }).toString('utf8')
            : '';
        if (text) {
          const part = `\n--- ${name} ---\n${text}`.slice(0, maxExtracted - totalText);
          totalText += part.length;
          entries.push(part);
        }
      } catch {
        entries.push(`[Could not extract ${name}]`);
      }
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries.join('\n').slice(0, maxExtracted) || 'The ZIP archive is empty.';
}

function readTar(buffer) {
  const entries = [];
  let totalText = 0;
  for (let offset = 0, count = 0; offset + 512 <= buffer.length && count < 500; count += 1) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
    const path = prefix ? `${prefix}/${name}` : name;
    const sizeText = header.toString('ascii', 124, 136).replace(/\0.*$/, '').trim();
    const size = Number.parseInt(sizeText || '0', 8);
    const type = header[156];
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > buffer.length) {
      return 'The TAR archive contains an invalid entry.';
    }

    entries.push(path);
    if (type !== 53 && textExtensions.test(path) && totalText < maxExtracted) {
      const text = buffer.toString('utf8', offset + 512, offset + 512 + size);
      const part = `\n--- ${path} ---\n${text}`.slice(0, maxExtracted - totalText);
      totalText += part.length;
      entries.push(part);
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries.join('\n').slice(0, maxExtracted) || 'The TAR archive is empty.';
}

function readArchive(name, contentType, data) {
  const filename = name.toLowerCase();
  if (filename.endsWith('.zip') || /\/(?:x-)?zip(?:$|;)/i.test(contentType)) return readZip(data);

  const compressedTar = filename.endsWith('.tgz') || filename.endsWith('.tar.gz');
  const gzip = compressedTar || filename.endsWith('.gz') || contentType.includes('gzip');
  if (compressedTar || filename.endsWith('.tar') || contentType.includes('x-tar')) {
    return readTar(gzip ? gunzipSync(data, { maxOutputLength: maxDownload }) : data);
  }
  if (gzip) {
    const decompressed = gunzipSync(data, { maxOutputLength: maxDownload });
    if (decompressed.subarray(257, 262).toString('ascii') === 'ustar') {
      return readTar(decompressed);
    }
    return textExtensions.test(filename.replace(/\.gz$/i, ''))
      ? decompressed.toString('utf8').slice(0, maxExtracted)
      : 'GZIP data was decompressed, but its file type is not a supported text format.';
  }
  return null;
}

async function puterImageToText(data, contentType) {
  const { puter } = await import('./puter-client.js');
  return puter.ai.img2txt(new Blob([data], { type: contentType || 'image/png' }));
}

async function puterAudioToText(data, contentType) {
  const { puter } = await import('./puter-client.js');
  const result = await puter.ai.speech2txt(
    new Blob([data], { type: contentType || 'audio/mpeg' }),
    { response_format: 'text' }
  );
  return typeof result === 'string' ? result : result?.text || JSON.stringify(result);
}

function runFfmpeg(args, input, outputLimit) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    let size = 0;
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > outputLimit) {
        child.kill('SIGKILL');
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`ffmpeg is required to read video attachments: ${error.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`ffmpeg could not process the video: ${stderr.trim()}`));
      resolve(Buffer.concat(chunks, size));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function splitJpegs(buffer, limit = 3) {
  const images = [];
  let start = -1;
  for (let i = 0; i + 1 < buffer.length; i += 1) {
    if (start < 0 && buffer[i] === 0xff && buffer[i + 1] === 0xd8) start = i;
    if (start >= 0 && buffer[i] === 0xff && buffer[i + 1] === 0xd9) {
      images.push(buffer.subarray(start, i + 2));
      start = -1;
      if (images.length >= limit) break;
    }
  }
  return images;
}

async function readVideo(data, contentType, readers) {
  const frames = await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-an',
    '-vf', 'fps=1/10,scale=768:-1', '-frames:v', '3',
    '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'
  ], data, 8 * 1024 * 1024);
  const jpegFrames = splitJpegs(frames);
  const imageToText = readers.imageToText || puterImageToText;
  const frameText = await Promise.all(jpegFrames.map((frame, index) =>
    imageToText(frame, 'image/jpeg').then((text) => `Frame ${index + 1}: ${text}`)
  ));

  let transcript = '';
  try {
    const wav = await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn',
      '-t', '120', '-ac', '1', '-ar', '16000', '-f', 'wav', 'pipe:1'
    ], data, 20 * 1024 * 1024);
    const audioToText = readers.audioToText || puterAudioToText;
    transcript = await audioToText(wav, 'audio/wav');
  } catch (error) {
    if (!/does not contain any stream|Output file is empty/i.test(error.message)) throw error;
  }

  const content = [...frameText, transcript && `Audio transcript: ${transcript}`]
    .filter(Boolean)
    .join('\n');
  return content || `No readable frames or audio were found (${contentType}).`;
}

export function buildPrompt(messageContent, attachmentContent) {
  return [messageContent?.trim(), attachmentContent?.trim()].filter(Boolean).join('\n\n');
}

export async function readAttachments(message, readers = {}) {
  const attachments = [...message.attachments.values()];
  if (!attachments.length) return '';

  const results = await Promise.all(attachments.map(async (attachment) => {
    const header = `Attachment "${attachment.name || 'unnamed'}" (${attachment.contentType || 'unknown type'}, ${attachment.size} bytes).`;
    try {
      const { data, contentType } = await download(attachment);
      const name = (attachment.name || '').toLowerCase();
      if (contentType.startsWith('text/') || textExtensions.test(name) ||
          /(?:json|xml|javascript)/i.test(contentType)) {
        return `${header}\n${data.toString('utf8').slice(0, maxExtracted)}`;
      }
      if (name.endsWith('.pdf') || contentType.includes('pdf')) {
        const text = decodePdf(data);
        return `${header}\n${text || 'No plain text was extractable. The attachment URL is available below.'}\nURL: ${attachment.url}`;
      }
      const archive = readArchive(name, contentType, data);
      if (archive !== null) return `${header}\n${archive}\nURL: ${attachment.url}`;
      if (contentType.startsWith('image/') || imageExtensions.test(name)) {
        const imageToText = readers.imageToText || puterImageToText;
        const text = await imageToText(data, contentType);
        return `${header}\nImage understanding:\n${text}\nURL: ${attachment.url}`;
      }
      if (contentType.startsWith('audio/') || audioExtensions.test(name)) {
        const audioToText = readers.audioToText || puterAudioToText;
        const text = await audioToText(data, contentType);
        return `${header}\nAudio transcription:\n${text}\nURL: ${attachment.url}`;
      }
      if (contentType.startsWith('video/') || videoExtensions.test(name)) {
        const text = readers.videoToText
          ? await readers.videoToText(data, contentType)
          : await readVideo(data, contentType, readers);
        return `${header}\nVideo understanding:\n${text}\nURL: ${attachment.url}`;
      }
      return `${header}\nBinary media is linked for reference; its contents were not decoded by this bot.\nURL: ${attachment.url}`;
    } catch (error) {
      return `${header}\nCould not read attachment: ${error.message}\nURL: ${attachment.url}`;
    }
  }));
  return results.join('\n\n');
}
