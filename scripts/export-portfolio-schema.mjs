import { writeFileSync } from 'node:fs';
import { z } from 'zod';
import { normalizedPortfolioSchema } from '../dist/schemas.js';

const schema = z.toJSONSchema(normalizedPortfolioSchema, { io: 'input' });
writeFileSync(
  new URL('../docs/normalized-portfolio.schema.json', import.meta.url),
  `${JSON.stringify(schema, null, 2)}\n`
);
