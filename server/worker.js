import { Worker } from "bullmq";
import { PDFLoader } from "@langchain/community/document_loaders/fs/pdf";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import crypto from 'crypto';
import fs from 'fs';
import { ensureIndex, index, embed, redisConnection } from './lib/shared.js';

console.log("🔧 Worker config:", {
  PINECONE_API_KEY: process.env.PINECONE_API_KEY ? 'SET' : 'NOT SET',
  REDIS: process.env.REDIS_URL ? 'REDIS_URL' : (process.env.REDIS_HOST || 'localhost'),
});

const jobProcessor = async (job) => {
    try {
        console.log(`🔄 Processing job ${job.id}...`);
        const data = job.data;
        const {name, email, path} = data;
        
        console.log(`📄 Loading PDF: ${name} for email: ${email}`);
        console.log(`📁 File path: ${path}`);
        
        if (!email || !email.trim()) {
            throw new Error("Email is required but not provided");
        }
        
        // Check if file exists
        if (!fs.existsSync(path)) {
            throw new Error(`PDF file not found at path: ${path}`);
        }
        
        console.log(`✅ File exists, loading PDF...`);
        const loader = new PDFLoader(path);
        const docs = await loader.load();
        console.log(`✅ Loaded ${docs.length} pages from PDF`);

        const splitter = new RecursiveCharacterTextSplitter({
          chunkSize: 1200,
          chunkOverlap: 250,
        });

        const splitDocs = (await splitter.splitDocuments(docs))
          .filter(d => d.pageContent.trim().length > 20);
        console.log(`✂️  Split into ${splitDocs.length} chunks`);

        if (splitDocs.length === 0) {
            throw new Error("No text chunks extracted from PDF (scanned/image-only PDF?)");
        }

        await ensureIndex();
        const vectors = await embed(
          splitDocs.map(d => `Document: ${name}\n${d.pageContent}`),
          'passage'
        );

        // Deterministic ids: re-uploading the same file for the same user overwrites instead of duplicating
        const idBase = crypto.createHash('sha1').update(`${email}|${name}`).digest('hex');
        const records = splitDocs.map((d, i) => ({
          id: `${idBase}-${i}`,
          values: vectors[i],
          metadata: {
            email,
            fileName: name,
            page: d.metadata?.loc?.pageNumber ?? 0,
            text: d.pageContent,
          },
        }));

        const idx = index();
        for (let i = 0; i < records.length; i += 100) {
          await idx.upsert({ records: records.slice(i, i + 100) });
        }
        console.log(`✅ Upserted ${records.length} chunks for ${email}`);

        fs.promises.unlink(path).catch(() => {});

    } catch (error) {
        console.error(`❌ Error processing job ${job.id}:`, error);
        console.error(`Error details:`, {
            message: error.message,
            stack: error.stack,
            jobData: job.data
        });
        throw error;
    }
}

const worker = new Worker(
  'file-upload-queue',
  jobProcessor,
  { 
    concurrency: 5,
    connection: redisConnection(),
  },
);  

worker.on("failed", (job, err) => {
  console.error(`❌ Job ${job.id} failed:`, err);
});

worker.on("completed", (job) => {
  console.log(`✅ Job ${job.id} completed`);
});

process.on("SIGTERM", async () => {
  console.log("Worker shutting down...");
  await worker.close();
  process.exit(0);
});

console.log("👷 Worker started and listening for jobs...");