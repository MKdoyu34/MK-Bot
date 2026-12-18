import 'dotenv/config';

export const imageBaseUrl =
  process.env.IMAGE_BASE_URL || 'https://api.openai.com/v1';
export const imageModel = process.env.IMAGE_MODEL || 'gpt-image-1';
