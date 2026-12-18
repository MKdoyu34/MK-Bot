import { SlashCommandBuilder } from 'discord.js';

export const commands = [
  new SlashCommandBuilder()
    .setName('ask')
    .setDescription('Ask MK-Bot a question.')
    .addStringOption((option) =>
      option.setName('prompt').setDescription('What would you like help with?').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('image')
    .setDescription('Generate an image.')
    .addStringOption((option) =>
      option.setName('prompt').setDescription('Describe the image.').setRequired(true)
    )
].map((command) => command.toJSON());
