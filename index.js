import 'dotenv/config';
import OpenAI from 'openai';
import {
  AttachmentBuilder,
  Client,
  Events,
  GatewayIntentBits,
  Partials
} from 'discord.js';
import { chat } from './chat.js';
import { imageBaseUrl, imageModel } from './image-config.js';
import { buildPrompt, readAttachments } from './files.js';
import { readFile } from 'node:fs/promises';

const { DISCORD_TOKEN } = process.env;
if (!DISCORD_TOKEN) throw new Error('Set DISCORD_TOKEN in .env.');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Channel]
});
const histories = new Map();
const historyLimit = 20;
const imageInstructions = await readFile(
  new URL('./mk-image.instructions.md', import.meta.url),
  'utf8'
);

function addHistory(channelId, role, content) {
  const history = histories.get(channelId) || [];
  history.push({ role, content });
  histories.set(channelId, history.slice(-historyLimit));
}

async function generateImage(prompt) {
  if (!process.env.IMAGE_API_KEY) throw new Error('Set IMAGE_API_KEY in .env to enable image generation.');
  const api = new OpenAI({ apiKey: process.env.IMAGE_API_KEY, baseURL: imageBaseUrl });
  const response = await api.images.generate({
    model: imageModel,
    prompt: `${imageInstructions}\n\nUser prompt: ${prompt}`
  });
  const image = response.data?.[0];
  if (image?.b64_json) return Buffer.from(image.b64_json, 'base64');
  if (image?.url) {
    const download = await fetch(image.url, { signal: AbortSignal.timeout(30_000) });
    if (!download.ok) throw new Error(`Image download returned HTTP ${download.status}.`);
    return Buffer.from(await download.arrayBuffer());
  }
  throw new Error('The image service returned no image.');
}

async function sendImage(channel, prompt) {
  const buffer = await generateImage(prompt);
  await channel.send({
    content: `Image: ${prompt.slice(0, 500)}`,
    files: [new AttachmentBuilder(buffer, { name: 'generated-image.png' })]
  });
}

async function sendText(channel, text) {
  const content = text || 'I could not produce a response.';
  for (let offset = 0; offset < content.length; offset += 1900) {
    await channel.send(content.slice(offset, offset + 1900));
  }
}

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;

  try {
    const imageMatch = message.content.match(/^!image(?:\s+([\s\S]+))?$/i);
    if (imageMatch) {
      const prompt = imageMatch[1]?.trim();
      if (!prompt) {
        await message.reply('Usage: `!image <prompt>`');
        return;
      }
      await message.channel.sendTyping();
      await sendImage(message.channel, prompt);
      return;
    }

    const isDm = !message.guild;
    const mentioned = client.user && message.mentions.has(client.user);
    if (!isDm && !mentioned) return;

    const attachmentText = await readAttachments(message);
    const messageText = message.content
      .replace(client.user ? new RegExp(`<@!?${client.user.id}>`, 'g') : /$^/, '')
      .trim();
    const prompt = buildPrompt(messageText, attachmentText);
    const history = histories.get(message.channelId) || [];
    await message.channel.sendTyping();
    const answer = await chat({ prompt: prompt || 'Please review the attached files.', history, userId: message.author.id });
    addHistory(message.channelId, 'user', prompt);
    addHistory(message.channelId, 'assistant', answer);
    await sendText(message.channel, answer);
  } catch (error) {
    console.error('Message handling failed:', error);
    await message.reply('I hit an error while handling that message. Please check the bot logs.');
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  try {
    const prompt = interaction.options.getString('prompt', true);
    if (interaction.commandName === 'image') {
      await interaction.deferReply();
      const buffer = await generateImage(prompt);
      await interaction.editReply({
        content: `Image: ${prompt.slice(0, 500)}`,
        files: [new AttachmentBuilder(buffer, { name: 'generated-image.png' })]
      });
      return;
    }
    if (interaction.commandName === 'ask') {
      await interaction.deferReply();
      const history = histories.get(interaction.channelId) || [];
      const answer = await chat({ prompt, history, userId: interaction.user.id });
      addHistory(interaction.channelId, 'user', prompt);
      addHistory(interaction.channelId, 'assistant', answer);
      await interaction.editReply(answer.slice(0, 2000));
      for (let offset = 2000; offset < answer.length; offset += 1900) {
        await interaction.followUp(answer.slice(offset, offset + 1900));
      }
    }
  } catch (error) {
    console.error('Command handling failed:', error);
    const response = { content: 'I hit an error while handling that command. Please check the bot logs.', ephemeral: true };
    if (interaction.deferred || interaction.replied) await interaction.followUp(response);
    else await interaction.reply(response);
  }
});

client.once(Events.ClientReady, (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);
});

await client.login(DISCORD_TOKEN);
