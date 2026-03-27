import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(__dirname, '..', 'config', 'categories.json'), 'utf-8'));

const keywordMap = new Map();
for (const [category, keywords] of Object.entries(config.keywords)) {
  for (const keyword of keywords) {
    keywordMap.set(keyword.toLowerCase(), category);
  }
}

/**
 * Categorize a transaction description using keyword matching.
 * Returns the matched category or the default category.
 */
export function categorize(description) {
  const lower = description.toLowerCase();
  for (const [keyword, category] of keywordMap) {
    if (lower.includes(keyword)) {
      return category;
    }
  }
  return config.defaultCategory;
}
