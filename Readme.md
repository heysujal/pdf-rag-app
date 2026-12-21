# PDF Chat

**Upload a PDF, ask questions in plain English, get answers grounded in your own documents.**

A full-stack RAG (retrieval-augmented generation) app. Each signed-in user gets a private knowledge base: PDFs are parsed and embedded in the background, and every answer comes only from that user's own files, with file name and page cited.

**Live:** [pdfask.vercel.app](https://pdfask.vercel.app) (frontend on Vercel, API + worker + Redis on Railway)

| | |
|---|---|
| **Frontend** | Next.js 16 (App Router), React 19, Tailwind v4, shadcn/ui, Clerk auth |
| **API** | Node 22, Express 5, Multer |
| **Background jobs** | BullMQ on Redis (retries, backoff, status polling) |
| **LLM** | Groq, `openai/gpt-oss-120b` |
| **Embeddings + vector DB** | Pinecone (hosted `multilingual-e5-large`, 1024 dims, cosine) |
| **Infra** | Docker, Railway (server + worker in one container, plus Railway Redis), Vercel |

This README is also a **logbook**: what I built, what broke, how I fixed it, and what I'd do next. Commit hashes are in `code` so you can run `git show <hash>`.

---

## Contents

1. [How it works](#1-how-it-works)
2. [Features](#2-features)
3. [Engineering decisions](#3-engineering-decisions)
4. [War stories: problems I hit and how I fixed them](#4-war-stories-problems-i-hit-and-how-i-fixed-them)
5. [Making the answers actually good](#5-making-the-answers-actually-good)
6. [Reliability and error handling](#6-reliability-and-error-handling)
7. [Timeline](#7-timeline)
8. [Run it locally](#8-run-it-locally)
9. [Deploy it (Railway + Vercel)](#9-deploy-it-railway--vercel)
10. [Known issues and next steps](#10-known-issues-and-next-steps)
11. [Resume highlights and interview talking points](#11-resume-highlights-and-interview-talking-points)
12. [More docs](#12-more-docs)

---

## 1. How it works

Two pipelines: a slow **write path** that runs in the background, and a fast **read path** that answers questions.

```mermaid
flowchart LR
    subgraph Browser["Browser (Next.js on Vercel, Clerk login)"]
        U[Upload PDF]
        Q[Ask a question]
    end

    subgraph Railway["Railway: one container"]
        API[Express API]
        W[BullMQ worker]
        FS[(uploads/ on local disk)]
    end

    R[(Railway Redis<br/>job queue)]
    P[(Pinecone<br/>vectors + metadata)]
    G[Groq LLM]

    U -- "POST /upload/pdf" --> API
    API -- "Multer writes file" --> FS
    API -- "enqueue job, return 202 + jobId" --> R
    R --> W
    W -- "read file, chunk, embed" --> FS
    W -- "upsert chunks tagged with email" --> P
    U -. "poll /upload/status/:jobId" .-> API

    Q -- "GET /ask" --> API
    API -- "embed question, top-15, filter by email" --> P
    API -- "question + retrieved chunks" --> G
    G -- "answer with citations" --> API
```

**Upload (write path).** The API saves the file and puts a job on the queue, then answers `202 Accepted` with a `jobId` right away. The worker loads the PDF, splits it into overlapping chunks, embeds them, and upserts them to Pinecone, each tagged with the owner's email. The UI polls the job and shows **Uploading → Processing → Ready**.

**Ask (read path).** The question is embedded, Pinecone returns the 15 closest chunks **belonging to that user**, and Groq answers from them with file and page citations. The reply is rendered as markdown.

---

## 2. Features

- **Private per user.** One shared index, but every vector carries the owner's email and every query filters on it. A different email gets nothing back (tested).
- **Async ingestion.** Parsing and embedding never block the upload request.
- **Live processing status.** The UI tells you when a PDF is ready, and shows an error if processing fails or takes over five minutes.
- **Cited answers.** Each excerpt given to the model carries `[file, page N]`, and answers mention the source.
- **Markdown replies.** Lists, bold text, tables and code blocks render properly.
- **Friendly errors.** Rate limits, empty libraries and network problems each get a clear message instead of raw API text.
- **Re-uploading doesn't duplicate.** Chunk IDs are deterministic, so uploading the same file again overwrites the matching chunks instead of adding copies. (If a new version is shorter, its leftover old chunks aren't removed yet.)

---

## 3. Engineering decisions

| Area | Decision | Why |
|---|---|---|
| Ingestion | **Queue + worker** (BullMQ), API returns `202` | PDF parsing and embedding take seconds to minutes. A queue keeps uploads instant, absorbs bursts, and gives retries for free. |
| Retries | 3 attempts, exponential backoff starting at 5 s | Embedding and vector DB calls fail transiently. Retrying hides it from users. |
| Worker concurrency | 5 (was 100) | 100 parallel PDF parses on a small container is a recipe for memory trouble. Lowered in the first Docker commit (`c01fc33`). |
| Deployment shape | **One container runs server and worker** (`Dockerfile.mono`) | The API saves uploads to disk and the worker reads them, so both must see the same filesystem. See [war story 1](#1-where-is-my-file-and-why-two-services-couldnt-work). |
| Multi-tenancy | One index, `email` in metadata, filter on every query | Cheaper and simpler than one index per user. Pinecone applies the filter during the search instead of after it. |
| Embeddings | Pinecone's hosted `multilingual-e5-large` | Groq has no embeddings API. Pinecone hosts embeddings next to the vectors, so there is **no third API key** to manage. |
| LLM | Groq `openai/gpt-oss-120b` | Fast inference and a 131k context window, which comfortably fits 15 chunks of context. |
| Index creation | Created idempotently at first use (`suppressConflicts`) | Avoids the "collection already exists" crash I hit when creating it at runtime. See [war story 4](#4-do-not-create-the-collection-at-runtime). |
| Chunk IDs | `sha1(email + fileName) + chunk index` | Re-uploads overwrite instead of piling up duplicates. Known gap: stale chunks from a longer earlier version stay. |
| Uploaded files | Deleted after a successful ingest | Keeps the container's disk from filling up. |
| Redis config | Accepts `REDIS_URL` (Railway) or host/port/password (local Docker) | The same code runs in both places. |
| Health check | `GET /` touches no dependencies | A slow vector DB must not make the platform think the server is dead and restart it. |
| API errors | One `getApiMessage()` helper in the UI | The backend returns strings, `{message}`, `{error, details}` and `429`s. One normaliser keeps raw errors out of the chat. |

---

## 4. War stories: problems I hit and how I fixed them

### 1. Where is my file? (and why two services couldn't work)

**What happened.** My first deployment plan was the "textbook" one: a separate service for the API, a separate one for the worker, and a separate one for the frontend. I even wrote `Dockerfile.server` and `Dockerfile.worker` for it (`1556560`). Then I stopped and asked the question I had skipped: *where does the uploaded file actually live?*

**Root cause.** Multer writes the PDF to the **local disk of the API container**, and the job only carries a **path** to the worker. With separate services, the worker has its own filesystem, and that path doesn't exist there. The design could never have worked.

**Options I weighed.**
1. Move uploads to object storage (S3 or a bucket) and pass a URL instead of a path. The "proper" fix, but more moving parts for this stage.
2. Share one volume between two services, which most platforms don't support.
3. Run the API and the worker in **one container** so they share a disk.

**What I did.** I took option 3: `Dockerfile.mono` runs both processes with `concurrently` (`737f2f0`), so the worker can open the exact path the API wrote. Server and worker still talk through Redis, so splitting them later is easy.

**What I'd do at scale.** Option 1. The mono container is a deliberate trade-off, and I wrote it down rather than hiding it (see [known issues](#10-known-issues-and-next-steps)).

### 2. Per-user filtering: the wrong key and a missing index

**What happened.** Separating users (`e595b84`) meant tagging every chunk with the owner's email and filtering every query by it.

**Root cause.** LangChain stores document metadata under a `metadata.` prefix in the payload, so the filter key had to be `metadata.email`, not `email`. Qdrant also needed a **payload index** on that field before filtering on it works well.

**Fix.** Filter on `metadata.email` and create the payload index (a one-off `create-index.js`, later run automatically by the worker). The code comments from that commit mark both as fixes.

**Lesson.** Multi-tenancy is a correctness feature, not a nice-to-have. After moving to Pinecone on 21 Dec I tested isolation directly: one email uploaded and queried successfully, and a different email got "No documents found".

### 3. Env vars that worked locally and not in the cloud

**What happened.** A run of tiny commits tells the story: `add redis pass` (`9db0a76`), `add qdrant api key` (`9a48c0a`), `remove hardcoded PORT` (`0a1b1c2`), `add log` (`dfdfe5b`).

**What the commits show.** The first version hard-coded `localhost:6379` for Redis and port `3001`, and connected to Qdrant without a key. None of that holds on a hosted platform: Redis has a password, the platform injects `PORT`, and a cloud vector DB needs an API key.

**Fix.** Everything is read from environment variables with sane local defaults, and the API binds to `0.0.0.0`. The worker logs which variables are set (`SET` or `NOT SET`, never the values) so a bad deploy is obvious from the logs.

**Same lesson, again, on Railway (21 Dec).** I set the domain's target port to 3001 and got `502` for several minutes. The logs showed the app listening on **8080**, because Railway injects `PORT`. The code was right (it reads `process.env.PORT`), and the platform config was wrong. I now check the logs for the actual port before configuring routing.

### 4. Do not create the collection at runtime

**What happened.** I hit a "collection already exists" error during deployment. My notes say it plainly: *"do not create collection name at runtime"*.

**Likely cause (my reading).** Several callers (the server, the worker, and retried jobs) can all try to create the same collection.

**Fix.** Treat index creation as idempotent. Today `ensureIndex()` calls Pinecone's `createIndex` with `suppressConflicts: true` and caches the promise, so concurrent callers share one attempt. If it fails, the cache resets so the next request can retry (the same retry-on-failure pattern I introduced in `612f0ff`).

### 5. The worker kept exiting, and "initialization at import time" is a trap

**What happened.** My deployment notes list "bullmq exiting directly". Separately, an early version of the server called `await initVectorStore()` at the top level (`c01fc33`), so if the vector DB was unreachable at boot, the API could not start at all, not even to answer a health check.

**Fix.** Redis host, port and password became configurable (`c01fc33`, `9db0a76`). Then `612f0ff` ("BACKEND_REVAMP") introduced lazy initialization: connect to the vector store on the first request, share one in-flight promise between concurrent callers, and **reset it on failure** so the next request retries. The health check no longer depends on any external service, and the server now handles `SIGTERM`/`SIGINT` so containers stop cleanly on redeploy.

### 6. Swapping the stack mid-project (Gemini + Qdrant to Groq + Pinecone)

**What happened (21 Dec).** I wanted Groq for the LLM and Pinecone for vectors. Groq doesn't offer embeddings, so the straight swap was impossible.

**Fix.** Use Pinecone's hosted embedding models. The API and worker now share one module, `server/lib/shared.js`, for the Pinecone client, index creation, embedding (batched 64 at a time) and Redis config, so the two processes can't drift apart. Qdrant and the Gemini packages are gone from the code, `docker-compose` and the docs.

**Dependency trap.** While adding a package I pinned `ioredis@6`, which conflicts with the `ioredis@5` that BullMQ and LangChain community both depend on, and `npm` refused to resolve (`ERESOLVE`). The fix was to remove the direct dependency and let BullMQ's own copy be the only one. Reading peer-dependency errors beats reaching for `--force`.

### 7. Deploying on Railway: three things the docs don't warn you about

1. **The first deploy failed within seconds.** Railway's auto-detect builder (Railpack) "failed to prepare the build": the repo root holds a client, a server and several Dockerfiles, not one app it can detect. Fix: point the service at `Dockerfile.mono`.
2. **Free plan means sleeping apps.** The platform required `sleepApplication` on my plan, and a sleeping container also sleeps the worker, so expect a slow first request after idle time. That is accepted for now and documented.
3. **Private networking and IPv6.** Railway's internal network uses IPv6 addresses, so the Redis connection sets `family: 0` (accept IPv4 or IPv6). Verified in production: the worker started, took a job, and completed it.

On the frontend, Vercel's project had its **Root Directory set to `client`**, so deploying from inside `client/` failed with "Root Directory does not exist". Deploying from the repo root fixed it.

### 8. "How do I know my PDF is ready?"

**What happened.** The old UI said "PDF is being processed" and left the user guessing. Asking a question before processing finished could only return an empty result, which looks like a bug in the answers.

**Fix (`02b2152`).** The upload now returns a `jobId`. A `/upload/status/:jobId` endpoint reports the BullMQ job state, only to the email that owns the job (anyone else gets `not_found`). The UI polls every 2 s, shows **Processing…**, then **Ready!**, and gives up with a clear error after 5 minutes. Completed jobs are kept for an hour (`removeOnComplete: { age: 3600 }`) so status checks don't race with cleanup.

---

## 5. Making the answers actually good

**The problem.** Before 21 Dec, the app gave poor answers unless the question was worded almost exactly like the text in the PDF. Vague questions ("what did she do at her last job?", "summarise this") came back as *"Not found in document."*, and sometimes the model filled gaps instead.

**My diagnosis.** Five things were stacking up, and I changed all of them together:

| Cause | Before | After |
|---|---|---|
| **Too little context.** The retriever returned only the top few chunks, so the right passage was often missing. | `k = 2`, later `k = 5` (`5c79c78`) | `k = 15` (`RETRIEVAL_TOP_K`) |
| **Chunks too small.** Facts were split from their surrounding context. | 1000 characters, 200 overlap | 1200 characters, 250 overlap, tiny fragments dropped |
| **Prompt too strict.** "Answer ONLY if explicitly present, else say *Not found in document.*" made the model refuse anything that needed a small inference. | Strict extractive prompt | Answers from context, may combine and summarise across excerpts, must not invent facts, treats vague questions generously |
| **No provenance.** The model couldn't tell which file or page a chunk came from. | Raw text only | Each excerpt labelled `[file, page N]`, and the embedding input includes the document name |
| **Temperature 0.** Fine for extraction, stiff for natural answers. | `0` | `0.2` |

**Result.** On a test resume PDF, "where did she study and what did she lead" returned a correct two-part answer with page citations, and "summarize this" returned a structured summary. Another user's email returned "No documents found".

**Honest caveat.** I verified this on a small test document, **not on a benchmark**, so there is no accuracy percentage here. The next step is a small eval set (see [next steps](#10-known-issues-and-next-steps)).

---

## 6. Reliability and error handling

I added a lot of defensive code early on, because a queue-based system fails silently if you let it:

- **Specific errors in the worker.** Missing email, missing file, empty PDF ("scanned/image-only?"), and vector DB failures each throw a distinct error with the job data logged, so a failed job tells you exactly why.
- **Retries with exponential backoff** on every job, and **failed jobs are kept** (`removeOnFail: false`) so they can be inspected.
- **Input validation** on `/ask` (missing email, non-string query) and on upload (no file).
- **Graceful shutdown.** `SIGTERM` and `SIGINT` close the queue and the worker before exiting, so a redeploy doesn't kill a half-finished job.
- **Lazy, retryable connections** to external services (see war story 5).
- **A health check with no dependencies**, so one slow service doesn't cause restart loops.
- **Safe logging.** Environment variables are logged as `SET` or `NOT SET`, never as values.
- **Retry on the LLM client** (`maxRetries: 2`) and a friendly UI message for `429` rate limits.
- **CORS allowlist**, not `*`, extendable with `CORS_ORIGINS`.

---

## 7. Timeline

| Date | What happened | Commits |
|---|---|---|
| 4 Jan 2026 | Next.js client with Clerk, Express API, BullMQ worker, Gemini + Qdrant | `245e17b`, `dd9db3c` |
| 11 Jan | **Dockerised**: docker-compose with Redis and Qdrant, env-driven config, retries and backoff, "answer only from context" prompt, concurrency 100 to 5 | `c01fc33` |
| 11 to 12 Jan | Deployment shake-out: root Dockerfile, Redis password, Qdrant key, split server and worker Dockerfiles, remove hard-coded port | `1c6a4ca`, `9db0a76`, `9a48c0a`, `1556560`, `0a1b1c2` |
| 12 Jan | **Backend revamp**: lazy init, retry-on-failure, dependency-free health check, graceful shutdown, safer error handling | `612f0ff`, `491b87b` |
| 13 Jan | **`Dockerfile.mono`**: server and worker in one container to share uploads. `k` 2 to 5. | `737f2f0`, `5c79c78` |
| 8 Feb | **Per-user separation**: email metadata, filtered retrieval, payload index. UI revamp with error normalisation. | `e595b84`, `e1110b9` |
| 16 Aug | `learn.md`: a 780-line architecture and interview guide | `a2e45af` |
| 21 Dec | **Switch to Groq + Pinecone**, better retrieval, job status polling, Railway Redis, markdown rendering, live deploy on Railway + Vercel | `02b2152`, `ab5083f`, `d43bf82` |

---

## 8. Run it locally

**You need:** Docker and Docker Compose, a [Groq API key](https://console.groq.com) and a [Pinecone API key](https://www.pinecone.io). The `pdf-rag` index is created automatically on first use.

```bash
cp server/.env.example server/.env      # add GROQ_API_KEY and PINECONE_API_KEY
docker-compose up --build               # Redis + API (:3001) + worker, hot reload
```

```bash
cd client
cp .env.example .env.local              # NEXT_PUBLIC_API_URL=http://localhost:3001, plus Clerk keys
npm install && npm run dev              # http://localhost:3000
```

**Server environment variables**

| Variable | Required | Notes |
|---|---|---|
| `GROQ_API_KEY` | yes | LLM |
| `PINECONE_API_KEY` | yes | Vector DB and embeddings |
| `REDIS_URL` | on Railway | Takes priority if set |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | locally | Used when `REDIS_URL` is absent |
| `PINECONE_INDEX` | no | Default `pdf-rag` |
| `GROQ_MODEL` | no | Default `openai/gpt-oss-120b` |
| `RETRIEVAL_TOP_K` | no | Default `15` |
| `CORS_ORIGINS` | no | Extra comma-separated origins |

**Troubleshooting**
- *Changes not showing up?* Edit files under `server/` and run `docker-compose restart server worker`.
- *Port in use?* Change the mapped ports in `docker-compose.yml` (3001, 6379).
- *Answers say no documents found?* Wait for the UI to show **Ready!**, and check the worker logs for the job.

---

## 9. Deploy it (Railway + Vercel)

**Backend on Railway** (one service from this repo, plus Redis):
1. Add a **Redis** service to the project.
2. On the app service: builder = Dockerfile, **Dockerfile path = `Dockerfile.mono`**, health check path `/`.
3. Variables: `GROQ_API_KEY`, `PINECONE_API_KEY`, `REDIS_URL=${{Redis.REDIS_URL}}`.
4. Generate a public domain and point it at the port in the logs (Railway sets `PORT`, usually 8080).

**Frontend on Vercel:** the project's root directory is `client`. Set `NEXT_PUBLIC_API_URL` to the Railway URL, plus the two Clerk keys, and deploy from the repo root.

---

## 10. Known issues and next steps

Being upfront about the gaps is part of the job.

| Priority | Issue | Plan |
|---|---|---|
| **Security** | The API **trusts the `email` sent by the client**. Clerk protects the UI, but anyone who knows an email can call `/ask` for it. This is an IDOR (broken object-level authorization) hole. | Verify the Clerk JWT on the server and read the identity from the token, never from the request. Key vectors by Clerk `userId`, not email. |
| Security | No upload size limit, no PDF magic-byte check, no rate limiting | Multer `limits`, content sniffing, `express-rate-limit` per user |
| Security | Prompt injection through PDF contents | Delimit untrusted context, validate output for higher-stakes use |
| Scale | Uploads live on one container's disk. Fine for one instance, but breaks if the app scales to several. | Object storage (S3 or R2) and pass a URL to the worker |
| Reliability | Free-plan sleeping also sleeps the worker | Paid plan, or split the worker into its own service once uploads are in object storage |
| Quality | No eval set, no measured accuracy | A small question-and-answer set per document type, run on every retrieval change |
| Quality | Plain vector search can miss exact terms (names, IDs) | Hybrid search (BM25 + dense), reranking, query rewriting |
| Product | Whole library is searched every time | Pick which PDF to ask about, show the source page next to the answer, conversation memory |
| Ops | Job logs are plain `console.log` | Structured logs, a failed-jobs dashboard |

---

## 11. Resume highlights and interview talking points

*Everything here is verified against the code in this repo. There is no user count, accuracy figure or latency number for this project, so none is claimed.*

### The project in one line

Built and deployed a multi-user RAG application: Next.js frontend (Vercel), Node API and BullMQ worker (Railway), Redis queue, Pinecone vector store, Groq LLM. Solo project, roughly 400 lines of server code and 400 of UI components.

### Candidate resume bullets

1. **End-to-end RAG product.** Designed and shipped a PDF question-answering app with async ingestion (Express, BullMQ, Redis), hosted embeddings and filtered vector search (Pinecone), and a Groq-hosted LLM, deployed across Railway and Vercel with Docker.
2. **Debugged a distributed-systems deployment problem.** Traced "queued but file not found" failures to the API and worker not sharing a filesystem (Multer writes locally, the worker only receives a path), weighed object storage versus shared volumes, and shipped a single-container deployment (`concurrently`) with a documented upgrade path.
3. **Diagnosed and fixed poor answer quality.** Improved retrieval by raising top-k from 5 to 15, resizing chunks, labelling excerpts with file and page, and rewriting an over-strict prompt that forced refusals on any question needing light inference, while keeping a no-fabrication rule.
4. **Multi-tenant data isolation.** Implemented per-user retrieval with metadata filtering on a shared index, tracked down a metadata-key bug (`email` vs `metadata.email`), and verified isolation with a second account after migrating the whole vector layer from Qdrant to Pinecone.
5. **Production-minded backend.** Retries with exponential backoff, kept failed jobs for inspection, graceful `SIGTERM` shutdown, lazy and retryable connections to external services, dependency-free health checks, idempotent index creation, and deterministic chunk IDs so re-uploads don't duplicate data.
6. **Better UX through job tracking.** Added a status endpoint (ownership-checked) and client polling so users see Uploading, Processing and Ready states, with timeouts and failure messages.
7. **Pragmatic migration.** Swapped the whole AI stack (Gemini + Qdrant to Groq + Pinecone) after finding Groq has no embeddings API, by moving embeddings to Pinecone's hosted models and centralising client setup in one shared module.
8. **Honest engineering.** Documented known security gaps (client-supplied identity, no rate limits) with concrete fixes rather than hiding them.

### Questions this project lets me answer well

- *Why a queue instead of processing in the request?* Latency, burst absorption, retries, independent scaling of reads and writes.
- *How do you isolate tenants in a vector DB?* Metadata filter on a shared index, versus index-per-tenant, and the trade-offs.
- *Why did answers get better?* Context size, chunking, prompt strictness, provenance, and why I didn't just turn the temperature up.
- *What would you change to scale this?* Object storage, separate worker service, hybrid search with reranking, semantic caching, server-verified identity.
- *What broke in production?* The shared-filesystem problem, the wrong metadata key, port mismatches, and import-time initialization.
- *What's your biggest known weakness?* The client-supplied email, and I know how to fix it.

### Honest caveats (so the bullets don't overclaim)

- Answer quality was verified on a small test document, not a benchmark.
- The Railway deployment runs on a free plan with sleeping enabled.
- Uploaded files are stored on the container's local disk (deleted after processing), so this is a single-instance design.
- Security hardening listed in [section 10](#10-known-issues-and-next-steps) is not done yet.

---

## 12. More docs

- [learn.md](learn.md): a 780-line deep dive into the architecture, scaling, security, and interview Q&A for RAG, Node, queues, React and Docker. (Written when the stack was Gemini + Qdrant, so some library names are out of date, but the concepts hold.)
- [client/docs/UI-CHANGES-JOURNEY.md](client/docs/UI-CHANGES-JOURNEY.md): why the chat UI is built the way it is (API message normalisation, stable list keys, scroll timing, URL encoding, focus handling).
