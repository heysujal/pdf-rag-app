import { Pinecone } from '@pinecone-database/pinecone';
import dotenv from 'dotenv';

dotenv.config();

export const INDEX_NAME = process.env.PINECONE_INDEX || 'pdf-rag';
export const EMBED_MODEL = 'multilingual-e5-large'; // 1024 dims, hosted by Pinecone (no extra API key)
export const EMBED_DIM = 1024;

export const pc = new Pinecone({ apiKey: process.env.PINECONE_API_KEY });

// Railway gives REDIS_URL (private network, IPv6 -> family 0). Falls back to host/port for local docker.
export function redisConnection() {
  if (process.env.REDIS_URL) {
    const u = new URL(process.env.REDIS_URL);
    return {
      host: u.hostname,
      port: Number(u.port) || 6379,
      username: u.username || undefined,
      password: decodeURIComponent(u.password) || undefined,
      family: 0,
      maxRetriesPerRequest: null,
    };
  }
  return {
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT) || 6379,
    password: process.env.REDIS_PASSWORD || undefined,
    maxRetriesPerRequest: null,
  };
}

let indexReady = null;
export function ensureIndex() {
  if (!indexReady) {
    indexReady = pc
      .createIndex({
        name: INDEX_NAME,
        dimension: EMBED_DIM,
        metric: 'cosine',
        spec: { serverless: { cloud: 'aws', region: 'us-east-1' } },
        waitUntilReady: true,
        suppressConflicts: true,
      })
      .catch((e) => {
        indexReady = null;
        throw e;
      });
  }
  return indexReady;
}

export const index = () => pc.index(INDEX_NAME);

export async function embed(texts, inputType) {
  const out = [];
  for (let i = 0; i < texts.length; i += 64) {
    const res = await pc.inference.embed({
      model: EMBED_MODEL,
      inputs: texts.slice(i, i + 64),
      parameters: { inputType, truncate: 'END' },
    });
    out.push(...res.data.map((d) => d.values));
  }
  return out;
}
