import assert from 'node:assert/strict';
import { deflateRawSync, gzipSync } from 'node:zlib';
import test from 'node:test';
import { buildPrompt, readAttachments } from './files.js';

const originalFetch = globalThis.fetch;

function attachmentResult({ name, contentType, bytes, readers = {} }) {
  const attachment = {
    name,
    contentType,
    size: bytes.length,
    url: 'https://cdn.discordapp.com/attachments/test/file'
  };
  globalThis.fetch = async () => new Response(bytes, {
    status: 200,
    headers: { 'content-type': contentType, 'content-length': String(bytes.length) }
  });
  return readAttachments({ attachments: new Map([['file', attachment]]) }, readers);
}

function makeTar(name, contents) {
  const bytes = Buffer.from(contents);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${bytes.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header[156] = 48;
  header.write('ustar\0', 257, 6, 'ascii');
  const padded = Buffer.alloc(Math.ceil(bytes.length / 512) * 512);
  bytes.copy(padded);
  return Buffer.concat([header, padded, Buffer.alloc(1024)]);
}

function makeZip(name, contents) {
  const filename = Buffer.from(name);
  const plain = Buffer.from(contents);
  const compressed = deflateRawSync(plain);
  const local = Buffer.alloc(30 + filename.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(plain.length, 22);
  local.writeUInt16LE(filename.length, 26);
  filename.copy(local, 30);

  const central = Buffer.alloc(46 + filename.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(plain.length, 24);
  central.writeUInt16LE(filename.length, 28);
  filename.copy(central, 46);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + compressed.length, 16);
  return Buffer.concat([local, compressed, central, end]);
}

test.after(() => {
  globalThis.fetch = originalFetch;
});

test('image OCR text is included with the user message in the chat prompt', async () => {
  const content = await attachmentResult({
    name: 'diagram.png',
    contentType: 'image/png',
    bytes: Buffer.from('fake image'),
    readers: { imageToText: async () => 'A flowchart with three steps.' }
  });
  const prompt = buildPrompt('Explain this image.', content);

  assert.match(prompt, /Explain this image\./);
  assert.match(prompt, /A flowchart with three steps\./);
});

test('audio transcription is included in the chat prompt', async () => {
  const content = await attachmentResult({
    name: 'voice.wav',
    contentType: 'audio/wav',
    bytes: Buffer.from('fake audio'),
    readers: { audioToText: async () => 'Turn left at the next street.' }
  });
  const prompt = buildPrompt('Transcribe this.', content);

  assert.match(prompt, /Turn left at the next street\./);
});

test('video understanding output is included in the chat prompt', async () => {
  const content = await attachmentResult({
    name: 'clip.mp4',
    contentType: 'video/mp4',
    bytes: Buffer.from('fake video'),
    readers: { videoToText: async () => 'Frame 1: a person enters. Audio transcript: hello.' }
  });
  const prompt = buildPrompt('Summarize this clip.', content);

  assert.match(prompt, /a person enters/);
  assert.match(prompt, /Audio transcript: hello/);
});

test('TAR and GZIP archives contribute extracted text to the prompt', async () => {
  const archive = gzipSync(makeTar('notes.txt', 'Remember the deployment checklist.'));
  const content = await attachmentResult({
    name: 'notes.tar.gz',
    contentType: 'application/gzip',
    bytes: archive
  });
  const prompt = buildPrompt('Summarize the archive.', content);

  assert.match(prompt, /Remember the deployment checklist\./);
});

test('ZIP archives contribute extracted text to the prompt', async () => {
  const content = await attachmentResult({
    name: 'notes.zip',
    contentType: 'application/zip',
    bytes: makeZip('notes.txt', 'The release window is Friday.')
  });
  const prompt = buildPrompt('What does the archive say?', content);

  assert.match(prompt, /The release window is Friday\./);
});
