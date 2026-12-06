// src/services/ai.service.js
// Encapsulates all interactions with Google's Gemini API.
// Interview points:
// - Service layer separates AI logic from HTTP controllers
// - generateEmbedding returns a 768-dim vector used for semantic search
// - generateSummary and generateTags use the generative model (not embedding)
// - Context truncation (first 8000 chars) prevents hitting token limits for large docs
//
// NOTE on embedding implementation:
// The @google/generative-ai SDK v0.24 does not correctly handle AQ. format API keys
// for the embedContent endpoint. We use direct HTTPS calls for embeddings instead,
// which are confirmed working. The generative model (for summaries/tags/Q&A) continues
// to use the SDK since that path works fine.

const https = require('https');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// Generative model: used for summaries, tags, Q&A
const generativeModel = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });

/**
 * Generate a 768-dimensional embedding vector for given text.
 * Uses direct HTTPS to the Generative Language API — bypasses SDK issues with AQ. keys.
 * Model: gemini-embedding-2 (confirmed available and working for this project).
 * outputDimensionality: 768 matches the Atlas Vector Search index configuration.
 */
const generateEmbedding = async (text) => {
  try {
    const truncated = text.slice(0, 8000);
    const apiKey = process.env.GEMINI_API_KEY;
    const payload = JSON.stringify({
      content: { parts: [{ text: truncated }] },
      outputDimensionality: 768,
    });

    const result = await new Promise((resolve, reject) => {
      const options = {
        hostname: 'generativelanguage.googleapis.com',
        path: `/v1beta/models/gemini-embedding-2:embedContent?key=${apiKey}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      };
      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode === 200) {
            resolve(JSON.parse(data));
          } else {
            reject(new Error(`Gemini API ${res.statusCode}: ${data.slice(0, 200)}`));
          }
        });
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });

    return result.embedding.values; // Array of 768 floats
  } catch (error) {
    console.error('Embedding generation failed:', error.message);
    return []; // Return empty array on failure — don't break the upload flow
  }
};

/**
 * Generate a concise summary of the provided text.
 */
const generateSummary = async (text) => {
  try {
    // Truncate to 50,000 characters to prevent excessive token usage
    const truncated = text.slice(0, 50000);
    const prompt = `You are a concise note-taking assistant. 
Summarize the following text in 3-5 clear sentences. 
Focus on the key concepts and main ideas.

Text:
${truncated}

Summary:`;
    const result = await generativeModel.generateContent(prompt);
    return result.response.text().trim();
  } catch (error) {
    console.error('Summary generation failed:', error.message);
    return 'Summary not available.';
  }
};

/**
 * Generate a detailed YouTube Video Overview (like Gemini's YouTube integration).
 */
const generateYouTubeOverview = async (transcript) => {
  try {
    const truncated = transcript.slice(0, 400000);
    const prompt = `You are an expert AI video analyst.
I am providing you with the raw auto-generated transcript of a YouTube video.
Please generate a comprehensive, highly readable Markdown overview of the video.

Format your response exactly like this:
## Video Overview
[A 1-2 paragraph executive summary of what the video is about and why it's valuable.]

## Key Takeaways
- [Bullet point 1]
- [Bullet point 2]
- [Bullet point 3...]

## Detailed Breakdown
[Break the video down into logical sections based on the flow of the transcript. Use markdown headers (###) for each section, and provide a paragraph explaining the content of that section.]

Raw Transcript:
${truncated}

Overview:`;
    const result = await generativeModel.generateContent(prompt);
    return result.response.text().trim();
  } catch (error) {
    console.error('YouTube overview generation failed:', error.message);
    return 'Failed to generate video overview. Please try again.';
  }
};

/**
 * Generate relevant tags for content.
 * Returns an array of tag name strings.
 */
const generateTags = async (text, existingTags = []) => {
  try {
    const truncated = text.slice(0, 100000);
    const prompt = `You are a knowledge management system.
Generate 3-6 relevant, concise topic tags for the following content.
Return ONLY a JSON array of lowercase tag strings, nothing else.
Tags should be single words or short phrases (e.g. ["javascript", "algorithms", "dynamic programming"]).

Content:
${truncated}

Tags:`;
    const result = await generativeModel.generateContent(prompt);
    const responseText = result.response.text().trim();
    // Parse JSON array from response
    const jsonMatch = responseText.match(/\[.*\]/s);
    if (jsonMatch) {
      const tags = JSON.parse(jsonMatch[0]);
      return tags.filter((t) => typeof t === 'string').slice(0, 6);
    }
    return [];
  } catch (error) {
    console.error('Tag generation failed:', error.message);
    return [];
  }
};

/**
 * Answer a question using retrieved context (RAG pattern).
 * Interview point: RAG = Retrieval Augmented Generation
 *   1. Retrieve relevant documents via vector search
 *   2. Inject them as context into the LLM prompt
 *   3. LLM answers based on YOUR data, not just general knowledge
 */
const askWithContext = async (question, contextChunks) => {
  try {
    // Keep fallback whole-resource RAG within a predictable prompt budget.
    // Chunk-level RAG naturally stays well below this limit.
    const MAX_CONTEXT_CHARS = 24000;
    const MAX_CHARS_PER_SOURCE = 6000;
    let remaining = MAX_CONTEXT_CHARS;
    const sections = [];

    for (let i = 0; i < contextChunks.length && remaining > 0; i += 1) {
      const chunk = contextChunks[i];
      const prefix = `[Source ${i + 1}: ${chunk.title}]\n`;
      const availableContent = Math.max(0, remaining - prefix.length);
      const content = (chunk.content || '').slice(0, Math.min(MAX_CHARS_PER_SOURCE, availableContent));
      if (!content) continue;
      const section = `${prefix}${content}`;
      sections.push(section);
      remaining -= section.length + 7; // separator length
    }

    const contextText = sections.join('\n\n---\n\n');

    const prompt = `You are a helpful AI assistant for a personal knowledge vault.
Answer the user's question based ONLY on the provided context.
If not found, say "I couldn't find relevant information in your vault for this question."
Be concise and cite which source(s) you used.

CONTEXT:
${contextText}

QUESTION: ${question}
ANSWER:`;

    const result = await generativeModel.generateContent(prompt);
    return result.response.text().trim();
  } catch (error) {
    console.error('AI Q&A failed:', error.message);
    throw new Error('Failed to generate answer');
  }
};

/**
 * Generate knowledge insights from user's recent content.
 */
const generateInsights = async (notesContent, documentsContent) => {
  try {
    const combined = [...notesContent, ...documentsContent]
      .slice(0, 10)
      .map((item) => `${item.title}: ${item.content?.slice(0, 300)}`)
      .join('\n');

    const prompt = `You are a learning analytics assistant.
Based on the following notes and documents from a student's knowledge vault, provide:
1. Top 5 frequently studied topics
2. Top 3 learning recommendations
Return as JSON with keys: "frequentTopics" (array of strings) and "recommendations" (array of strings).

Content:
${combined}

Response (JSON only):`;

    const result = await generativeModel.generateContent(prompt);
    const responseText = result.response.text().trim();
    const jsonMatch = responseText.match(/\{.*\}/s);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]);
    }
    return { frequentTopics: [], recommendations: [] };
  } catch (error) {
    console.error('Insights generation failed:', error.message);
    return { frequentTopics: [], recommendations: [] };
  }
};

module.exports = {
  generateEmbedding,
  generateSummary,
  generateYouTubeOverview,
  generateTags,
  askWithContext,
  generateInsights,
};
