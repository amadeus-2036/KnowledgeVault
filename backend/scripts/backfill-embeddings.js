/**
 * scripts/backfill-embeddings.js
 * 
 * One-time script to regenerate embeddings for all existing notes and documents
 * that currently have empty embedding arrays (i.e., were created before the
 * embedding pipeline was working, or before the model name fix).
 * 
 * Usage:
 *   cd backend
 *   node scripts/backfill-embeddings.js
 * 
 * Safe to run multiple times — only processes records with empty embeddings.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const https = require('https');

// ─── Models ──────────────────────────────────────────────────────────────────
const Note = require('../src/models/Note.model');
const Document = require('../src/models/Document.model');

// ─── Embedding via direct HTTPS (SDK has issues with AQ. format keys) ────────
const generateEmbedding = (text) => {
  return new Promise((resolve, reject) => {
    const truncated = text.slice(0, 8000);
    const apiKey = process.env.GEMINI_API_KEY;
    const payload = JSON.stringify({
      content: { parts: [{ text: truncated }] },
      outputDimensionality: 768,
    });
    const options = {
      hostname: 'generativelanguage.googleapis.com',
      path: `/v1beta/models/gemini-embedding-2:embedContent?key=${apiKey}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode === 200) resolve(JSON.parse(data).embedding.values);
        else reject(new Error(`Gemini API ${res.statusCode}: ${data.slice(0, 200)}`));
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
};

// ─── Throttle Helper ─────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Main ─────────────────────────────────────────────────────────────────────
const main = async () => {
  console.log('🔌 Connecting to MongoDB Atlas...');
  await mongoose.connect(process.env.MONGODB_URI);
  console.log('✅ Connected.\n');

  // ── Notes ────────────────────────────────────────────────────────────────
  // Load embeddings even though select: false is on model
  const notes = await Note.find({ $or: [{ embedding: { $exists: false } }, { embedding: { $size: 0 } }] })
    .select('+embedding title content');

  console.log(`📝 Found ${notes.length} notes with missing embeddings.`);

  let noteSuccess = 0;
  let noteFail = 0;

  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    try {
      const text = `${note.title}\n\n${note.content}`;
      const embedding = await generateEmbedding(text);
      await Note.findByIdAndUpdate(note._id, { embedding });
      noteSuccess++;
      process.stdout.write(`\r  Notes: ${noteSuccess} done, ${noteFail} failed (${i + 1}/${notes.length})`);
    } catch (err) {
      noteFail++;
      console.error(`\n  ❌ Note ${note._id} failed: ${err.message}`);
    }
    // Throttle to ~5 req/sec to avoid API rate limits
    await sleep(200);
  }

  console.log(`\n✅ Notes complete: ${noteSuccess} updated, ${noteFail} failed.\n`);

  // ── Documents ────────────────────────────────────────────────────────────
  const documents = await Document.find({ $or: [{ embedding: { $exists: false } }, { embedding: { $size: 0 } }] })
    .select('+embedding +extractedText name aiSummary');

  console.log(`📄 Found ${documents.length} documents with missing embeddings.`);

  let docSuccess = 0;
  let docFail = 0;

  for (let i = 0; i < documents.length; i++) {
    const doc = documents[i];
    try {
      // Use extractedText if available, fall back to aiSummary
      const text = `${doc.name}\n\n${doc.extractedText || doc.aiSummary || ''}`;
      if (!text.trim()) {
        console.warn(`\n  ⚠️  Document ${doc._id} has no text to embed, skipping.`);
        continue;
      }
      const embedding = await generateEmbedding(text);
      await Document.findByIdAndUpdate(doc._id, { embedding });
      docSuccess++;
      process.stdout.write(`\r  Documents: ${docSuccess} done, ${docFail} failed (${i + 1}/${documents.length})`);
    } catch (err) {
      docFail++;
      console.error(`\n  ❌ Document ${doc._id} failed: ${err.message}`);
    }
    await sleep(200);
  }

  console.log(`\n✅ Documents complete: ${docSuccess} updated, ${docFail} failed.\n`);

  console.log('🎉 Backfill complete! Summary:');
  console.log(`   Notes:     ${noteSuccess} updated, ${noteFail} failed`);
  console.log(`   Documents: ${docSuccess} updated, ${docFail} failed`);
  console.log('\n⚠️  Remember to create Atlas Vector Search indexes if you haven\'t already!');
  console.log('   See the implementation_plan.md for the exact JSON configuration.\n');

  await mongoose.disconnect();
  process.exit(0);
};

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
