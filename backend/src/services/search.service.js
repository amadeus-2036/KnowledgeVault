// src/services/search.service.js
// Implements both full-text and semantic (vector) search.
// Interview points:
// - Full-text search: MongoDB $text operator on indexed fields (fast, keyword-based)
// - Semantic search: $vectorSearch aggregation (meaning-based, finds similar content)
// - We merge and deduplicate results from both methods for hybrid search
// - Semantic search requires a Vector Search index configured in MongoDB Atlas UI

const Note = require('../models/Note.model');
const Document = require('../models/Document.model');
const ResourceChunk = require('../models/ResourceChunk.model');
const { generateEmbedding } = require('./ai.service');

/**
 * Full-text search across notes and documents.
 * Uses MongoDB's $text operator on text-indexed fields.
 */
const fullTextSearch = async (query, userId, repositoryId = null) => {
  const noteQuery = { user: userId, $text: { $search: query } };
  const docQuery = { user: userId, $text: { $search: query } };
  
  if (repositoryId) {
    noteQuery.repository = repositoryId;
    docQuery.repository = repositoryId;
  }

  const [notes, documents] = await Promise.all([
    Note.find(noteQuery)
      .select({ score: { $meta: 'textScore' }, title: 1, content: 1, tags: 1, createdAt: 1 })
      .sort({ score: { $meta: 'textScore' } })
      .populate('tags', 'name color')
      .limit(10),

    Document.find(docQuery)
      .select({ score: { $meta: 'textScore' }, name: 1, originalName: 1, fileType: 1, aiSummary: 1, tags: 1, createdAt: 1 })
      .sort({ score: { $meta: 'textScore' } })
      .populate('tags', 'name color')
      .limit(5),
  ]);

  return {
    notes: notes.map((n) => ({ ...n.toObject(), type: 'note' })),
    documents: documents.map((d) => ({ ...d.toObject(), type: 'document' })),
  };
};

/**
 * Semantic search using vector similarity.
 * Interview point: Atlas Vector Search uses HNSW index for approximate nearest neighbor search.
 * This is O(log n) — much faster than brute-force cosine similarity on every document.
 *
 * IMPORTANT: Requires "notes_semantic_index" and "documents_semantic_index" 
 * to be created in MongoDB Atlas UI (see README for setup).
 * 
 * The vector search index must be configured with:
 * - numDimensions: 768  (matching text-embedding-004 with outputDimensionality: 768)
 * - similarity: "cosine"
 * - A filter field on "user" (ObjectId) to allow per-user scoping inside the index
 */
const mongoose = require('mongoose');

const semanticSearch = async (query, userId, repositoryId = null, existingQueryEmbedding = null) => {
  const queryEmbedding = existingQueryEmbedding || await generateEmbedding(query);
  if (!queryEmbedding || queryEmbedding.length === 0) {
    console.warn('Semantic search: embedding generation returned empty array, falling back to full-text search.');
    return fullTextSearch(query, userId, repositoryId);
  }

  // Build the filter for Atlas $vectorSearch — user must be listed as a filter field in the index
  const vectorFilter = {
    user: { $eq: new mongoose.Types.ObjectId(userId) },
  };
  if (repositoryId) {
    vectorFilter.repository = { $eq: new mongoose.Types.ObjectId(repositoryId) };
  }

  try {
    const [notes, documents] = await Promise.all([
      Note.aggregate([
        {
          $vectorSearch: {
            index: 'notes_semantic_index',
            path: 'embedding',
            queryVector: queryEmbedding,
            numCandidates: 200,
            limit: 20,
            filter: vectorFilter,
          },
        },
        {
          $addFields: { score: { $meta: 'vectorSearchScore' }, type: 'note' },
        },
        {
          $limit: 10,
        },
        {
          $lookup: { from: 'tags', localField: 'tags', foreignField: '_id', as: 'tags' },
        },
        {
          $project: { title: 1, content: 1, tags: 1, createdAt: 1, score: 1, type: 1, aiSummary: 1 },
        },
      ]),

      Document.aggregate([
        {
          $vectorSearch: {
            index: 'documents_semantic_index',
            path: 'embedding',
            queryVector: queryEmbedding,
            numCandidates: 200,
            limit: 20,
            filter: vectorFilter,
          },
        },
        {
          $addFields: { score: { $meta: 'vectorSearchScore' }, type: 'document' },
        },
        {
          $limit: 5,
        },
        {
          $lookup: { from: 'tags', localField: 'tags', foreignField: '_id', as: 'tags' },
        },
        {
          $project: { name: 1, originalName: 1, fileType: 1, aiSummary: 1, tags: 1, createdAt: 1, score: 1, type: 1 },
        },
      ]),
    ]);

    console.log(`Semantic search results: ${notes.length} notes, ${documents.length} documents`);
    return { notes, documents };
  } catch (error) {
    // Surface the full error so it's visible in Render logs for debugging
    console.error('❌ Semantic search failed. Details:', {
      message: error.message,
      code: error.code,
      codeName: error.codeName,
    });
    console.warn('⚠️  Falling back to full-text search. Ensure Atlas Vector Search indexes exist:');
    console.warn('   - notes_semantic_index on collection "notes" (path: embedding, numDimensions: 768)');
    console.warn('   - documents_semantic_index on collection "documents" (path: embedding, numDimensions: 768)');
    return fullTextSearch(query, userId, repositoryId);
  }
};

// Chunk-level semantic retrieval for RAG. It returns relevant sections rather
// than full resources, so the LLM receives precise context.
const semanticChunkSearch = async (query, userId, repositoryId = null, existingQueryEmbedding = null) => {
  const queryEmbedding = existingQueryEmbedding || await generateEmbedding(query);
  if (!queryEmbedding || queryEmbedding.length === 0) return [];

  const filter = { user: { $eq: new mongoose.Types.ObjectId(userId) } };
  if (repositoryId) filter.repository = { $eq: new mongoose.Types.ObjectId(repositoryId) };

  try {
    return await ResourceChunk.aggregate([
      {
        $vectorSearch: {
          index: 'resource_chunks_semantic_index',
          path: 'embedding',
          queryVector: queryEmbedding,
          numCandidates: 200,
          limit: 12,
          filter,
        },
      },
      { $addFields: { score: { $meta: 'vectorSearchScore' } } },
      { $limit: 6 },
      {
        $project: {
          title: 1,
          content: 1,
          resourceId: 1,
          resourceType: 1,
          chunkIndex: 1,
          score: 1,
        },
      },
    ]);
  } catch (error) {
    console.error('Chunk-level semantic retrieval failed:', error.message);
    return [];
  }
};

module.exports = { fullTextSearch, semanticSearch, semanticChunkSearch };
