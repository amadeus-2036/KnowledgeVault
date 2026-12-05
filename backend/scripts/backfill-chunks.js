/**
 * Creates chunk-level embeddings for resources that existed before chunk RAG.
 * Usage: cd backend && node scripts/backfill-chunks.js
 */

require('dotenv').config();
const mongoose = require('mongoose');
const Note = require('../src/models/Note.model');
const Document = require('../src/models/Document.model');
const ResourceChunk = require('../src/models/ResourceChunk.model');
const { indexResourceChunks } = require('../src/services/chunking.service');

const indexIfMissing = async (resource, resourceType, title, content) => {
  if (!content || !content.trim()) return false;
  const alreadyIndexed = await ResourceChunk.exists({ resourceId: resource._id, resourceType });
  if (alreadyIndexed) return false;

  await indexResourceChunks({
    resourceId: resource._id,
    resourceType,
    user: resource.user,
    repository: resource.repository,
    title,
    content,
  });
  return true;
};

const main = async () => {
  if (!process.env.MONGODB_URI || !process.env.GEMINI_API_KEY) {
    throw new Error('MONGODB_URI and GEMINI_API_KEY must be set.');
  }

  await mongoose.connect(process.env.MONGODB_URI);
  console.log('Connected to MongoDB. Backfilling chunk-level RAG records...');

  const notes = await Note.find({}).select('title content user repository');
  const documents = await Document.find({}).select('name aiSummary user repository +extractedText');
  let indexed = 0;
  let skipped = 0;
  let failed = 0;

  for (const note of notes) {
    try {
      if (await indexIfMissing(note, 'note', note.title, note.content)) indexed += 1;
      else skipped += 1;
    } catch (error) {
      failed += 1;
      console.error(`Note ${note._id} failed: ${error.message}`);
    }
  }

  for (const document of documents) {
    try {
      const content = document.extractedText || document.aiSummary;
      if (await indexIfMissing(document, 'document', document.name, content)) indexed += 1;
      else skipped += 1;
    } catch (error) {
      failed += 1;
      console.error(`Document ${document._id} failed: ${error.message}`);
    }
  }

  console.log(`Completed. Resources indexed: ${indexed}; skipped: ${skipped}; failed: ${failed}.`);
  await mongoose.disconnect();
};

main().catch(async (error) => {
  console.error('Chunk backfill failed:', error.message);
  await mongoose.disconnect();
  process.exit(1);
});
