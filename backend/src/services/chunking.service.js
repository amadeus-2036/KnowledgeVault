const ResourceChunk = require('../models/ResourceChunk.model');
const { generateEmbedding } = require('./ai.service');

const DEFAULT_CHUNK_SIZE = 1200;
const DEFAULT_CHUNK_OVERLAP = 200;

// Character-based chunks keep the implementation dependency-free while still
// respecting words where possible. The overlap preserves boundary context.
const splitIntoChunks = (text, chunkSize = DEFAULT_CHUNK_SIZE, overlap = DEFAULT_CHUNK_OVERLAP) => {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  if (normalized.length <= chunkSize) return [normalized];

  const chunks = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(start + chunkSize, normalized.length);
    if (end < normalized.length) {
      const lastSpace = normalized.lastIndexOf(' ', end);
      if (lastSpace > start + Math.floor(chunkSize * 0.6)) end = lastSpace;
    }
    const chunk = normalized.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= normalized.length) break;

    // Preserve overlap without starting the next chunk halfway through a word.
    let nextStart = Math.max(end - overlap, start + 1);
    if (normalized[nextStart] !== ' ') {
      const nextSpace = normalized.indexOf(' ', nextStart);
      if (nextSpace !== -1) nextStart = nextSpace + 1;
    }
    start = nextStart;
  }
  return chunks;
};

// Generates sequentially to avoid bursts of embedding requests for large files.
const indexResourceChunks = async ({ resourceId, resourceType, user, repository, title, content }) => {
  const chunks = splitIntoChunks(content);
  if (chunks.length === 0) {
    await ResourceChunk.deleteMany({ resourceId, resourceType });
    return 0;
  }

  const records = [];
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const embedding = await generateEmbedding(`${title}\n\n${chunks[chunkIndex]}`);
    if (!embedding || embedding.length === 0) {
      throw new Error(`Embedding generation failed for chunk ${chunkIndex}`);
    }
    records.push({
      user,
      repository: repository || null,
      resourceId,
      resourceType,
      title,
      content: chunks[chunkIndex],
      chunkIndex,
      embedding,
    });
  }

  await ResourceChunk.deleteMany({ resourceId, resourceType });
  await ResourceChunk.insertMany(records);
  return records.length;
};

const deleteResourceChunks = (resourceId, resourceType) =>
  ResourceChunk.deleteMany({ resourceId, resourceType });

module.exports = {
  splitIntoChunks,
  indexResourceChunks,
  deleteResourceChunks,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_CHUNK_OVERLAP,
};
