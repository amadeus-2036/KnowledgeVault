// Chunk-level records used by the RAG pipeline.
// Each chunk belongs to one note or document and has its own embedding, which
// lets Ask My Vault retrieve the most relevant section instead of a whole file.

const mongoose = require('mongoose');

const resourceChunkSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    repository: { type: mongoose.Schema.Types.ObjectId, ref: 'Repository', default: null, index: true },
    resourceId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    resourceType: { type: String, enum: ['note', 'document'], required: true },
    title: { type: String, required: true, trim: true },
    content: { type: String, required: true },
    chunkIndex: { type: Number, required: true, min: 0 },
    embedding: { type: [Number], required: true, select: false },
  },
  { timestamps: true }
);

// Prevent duplicate sections when a resource is re-indexed after an edit.
resourceChunkSchema.index({ resourceId: 1, resourceType: 1, chunkIndex: 1 }, { unique: true });

module.exports = mongoose.model('ResourceChunk', resourceChunkSchema);
