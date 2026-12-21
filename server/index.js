import express from 'express';
import multer from 'multer';
import cors from 'cors'
import { Queue } from 'bullmq';
import { ChatGroq } from "@langchain/groq";
import fs from 'fs'
import { ensureIndex, index, embed, redisConnection } from './lib/shared.js';

if (!fs.existsSync("uploads")) {
  fs.mkdirSync("uploads");
}

const PORT = process.env.PORT || 3001;
const app = express();
app.use(express.json());
const allowedOrigins = [
  'http://localhost:3000',
  'https://pdfask.vercel.app',
  ...(process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
];
app.use(cors({ origin: allowedOrigins }))

// Retrieval: pull plenty of chunks; the LLM filters. Too few (old k=5) made answers miss details.
const TOP_K = Number(process.env.RETRIEVAL_TOP_K) || 15;

async function retrieve(email, query) {
  await ensureIndex();
  const [qvec] = await embed([query], 'query');
  const res = await index().query({
    vector: qvec,
    topK: TOP_K,
    includeMetadata: true,
    filter: { email: { $eq: email } },
  });
  return (res.matches || []).filter(m => m.metadata?.text);
}

// ========================================
// QUEUE SETUP
// ========================================
const q = new Queue('file-upload-queue', { connection: redisConnection() });

// ========================================
// MULTER SETUP
// ========================================
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, 'uploads/')
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9)
    cb(null, uniqueSuffix + '-' + file.originalname)
  }
})
const upload = multer({ storage });

// ========================================
// LLM SETUP
// ========================================
const llm = new ChatGroq({
    model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
    temperature: 0.2,
    maxRetries: 2,
    apiKey: process.env.GROQ_API_KEY,
})

// ========================================
// ROUTES
// ========================================

// Health check - does NOT depend on Pinecone
app.get('/', (req, res) => {
    return res.status(200).json({
        status: "ok",
        service: "pdf-rag-server"
    })
})

// Query endpoint - lazily initializes Pinecone
app.get('/ask', async (req, res) => {
    const query = req.query.query;
    const email = req.query.email;
    console.log("🔍 Query received");
    console.log({email, query});

    if(!email || email?.trim() === ''){
      return res.status(200).json("Email not found")
    }
    if (!query || typeof query !== "string") {
      return res.status(400).json({ error: "Invalid query" });
    }
    
    try {
      const matches = await retrieve(email.trim(), query);
      console.log(`✅ Retrieved ${matches.length} chunks`);

      if (matches.length === 0) {
        return res.status(200).json({ message: "No documents found for your account. Please upload a PDF first." });
      }

      const context = matches
        .map(m => `[${m.metadata.fileName}, page ${m.metadata.page}]\n${m.metadata.text}`)
        .join("\n\n---\n\n");

      const SYSTEM_PROMPT = `You are a helpful assistant that answers questions about the user's uploaded PDF documents.

Use the Context excerpts below (retrieved from the user's documents, with file name and page) as your source of truth.

Guidelines:
1. Answer from the Context. You may combine information across excerpts, summarise, list, compare and draw
   reasonable conclusions that the text directly supports. The user will often ask vaguely worded or broad
   questions ("what is this about", "his experience", "summarise") - interpret them generously using the Context.
2. Never invent facts that are not supported by the Context. If the Context truly has nothing relevant,
   say "I couldn't find that in your documents." and, if useful, mention what the documents do cover.
3. If the question is ambiguous and several documents match, answer for each and name the file.
4. For greetings or thanks, reply briefly and politely.
5. Be concise and well structured. Mention page numbers when helpful.

Context:
${context}`;

      const aiMsg = await llm.invoke([
          ["system", SYSTEM_PROMPT],
          ["human", query]
      ]);

      return res.status(200).json({
          message: aiMsg.content
      })
    } catch (err) {
      console.error("❌ Error in /ask:", err);
      return res.status(503).json({
        error: "Service temporarily unavailable",
        details: err.message
      });
    }
})

// Upload endpoint - does NOT depend on Pinecone
app.post('/upload/pdf', upload.single('pdfFile'), async (req, res) => {
    const file = req.file;
    const email = req.body.email;
    if (!file) {
        return res.status(400).json({
            error: "no file received"
        })
    }
    
    try {
      const job = await q.add('chunkify', {
          name: file.originalname,
          dest: file.destination,
          path: file.path,
          email: email
      }, {
        attempts: 3,
        backoff: { type: "exponential", delay: 5000 },
        removeOnComplete: { age: 3600 },
        removeOnFail: false,
      });
      
      return res.status(202).json({
          success: true,
          jobId: job.id,
          message: "PDF is being processed"
      })
    } catch (err) {
      console.error("Queue error:", err);
      return res.status(500).json({
        error: "Failed to queue PDF processing",
        details: err.message
      });
    }
})

// Processing status for an uploaded PDF (client polls this)
app.get('/upload/status/:jobId', async (req, res) => {
    try {
      const job = await q.getJob(req.params.jobId);
      const email = req.query.email;
      if (!job || !email || job.data.email !== email) {
        return res.status(404).json({ state: "not_found" });
      }
      const state = await job.getState();
      // BullMQ retries failed jobs; only report "failed" once attempts are exhausted
      const out = { state, fileName: job.data.name };
      if (state === 'failed') out.error = job.failedReason;
      return res.status(200).json(out);
    } catch (err) {
      return res.status(500).json({ state: "unknown", error: err.message });
    }
})

// ========================================
// GRACEFUL SHUTDOWN
// ========================================
const shutdown = async (signal) => {
    console.log(`\n⚠️  Received ${signal}, shutting down gracefully...`);
    
    try {
        // Close queue connections
        await q.close();
        console.log("✅ BullMQ queue closed");
        
        // Close server
        console.log("✅ Server stopped");
        console.log("👋 Goodbye!");
        process.exit(0);
    } catch (err) {
        console.error("❌ Error during shutdown:", err);
        process.exit(1);
    }
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ========================================
// SERVER START
// ========================================
app.listen(PORT, "0.0.0.0", (err) => {
    if (err) {
        console.error("Failed to start server:", err);
        process.exit(1);
    } else {
        console.log(`🚀 Server running on port ${PORT}`);
        console.log(`📍 Health check: http://0.0.0.0:${PORT}/`);
    }
})