/**
 * ============================================================
 * Student AI Tutor — MVP
 * Academic Prototype | Minimum Viable Product
 * ============================================================
 *
 * IN-MEMORY ONLY — no database, single session.
 * Server restart = everything resets. That's fine for a demo.
 *
 * ENDPOINTS:
 *   POST /api/setup   - upload PDF + YouTube URL + exercises
 *                       → builds in-memory sessionContext
 *   POST /api/chat    - send a message
 *                       → Claude answers using sessionContext
 *
 * RUN:
 *   npm install
 *   node server.js
 *   → http://localhost:3000
 * ============================================================
 */

'use strict';

require('dotenv').config();

const express   = require('express');
const multer    = require('multer');
const path      = require('path');
const fs        = require('fs');
const Anthropic = require('@anthropic-ai/sdk');

let pdfParse;
try { pdfParse = require('pdf-parse/lib/pdf-parse.js'); }
catch { pdfParse = require('pdf-parse'); }

const app  = express();
const PORT = 3000;

// ── API key check ─────────────────────────────────────────────────────────────
if (!process.env.ANTHROPIC_API_KEY) {
  console.error('\n❌  ANTHROPIC_API_KEY missing in .env file.\n');
  process.exit(1);
}

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL     = 'claude-sonnet-4-5';

// ── In-memory storage (THE WHOLE "DATABASE") ─────────────────────────────────
// Single session. Resets when server restarts.
let sessionContext = {
  knowledge:     '',     // combined PDF + YouTube + exercises text
  chatHistory:   [],     // array of { role: 'user' | 'assistant', content: '...' }
  isReady:       false   // true after /api/setup succeeds
};

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── Multer for PDF upload ─────────────────────────────────────────────────────
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR);

const upload = multer({
  dest: UPLOADS_DIR,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf' ||
        file.originalname.toLowerCase().endsWith('.pdf')) cb(null, true);
    else cb(new Error('Only PDF files allowed.'));
  }
});

// ── Helper: get YouTube transcript ────────────────────────────────────────────
async function fetchTranscript(url) {
  const match = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([^&\n?#]{11})/);
  if (!match) throw new Error('رابط YouTube غير صالح.');

  const mod = await import('youtube-transcript');
  const YT  = mod.YoutubeTranscript ?? mod.default;

  let items;
  try { items = await YT.fetchTranscript(match[1], { lang: 'ar' }); }
  catch {
    try { items = await YT.fetchTranscript(match[1]); }
    catch { throw new Error('الفيديو لا يحتوي على ترجمة / captions.'); }
  }
  if (!items?.length) throw new Error('الترجمة فارغة.');
  return items.map(i => i.text).join(' ');
}

// =============================================================================
//  ENDPOINT 1 — /api/setup
//  Builds sessionContext from PDF, YouTube, and exercises.
// =============================================================================
app.post('/api/setup', upload.single('pdf'), async (req, res) => {
  console.log('[/api/setup] received setup request');
  const filePath = req.file?.path;

  try {
    const parts = [];

    // 1. PDF
    if (req.file) {
      const buffer = fs.readFileSync(filePath);
      const parsed = await pdfParse(buffer);
      const text   = parsed.text.trim();
      if (text.length > 30) {
        parts.push(`## درس الأستاذ (PDF):\n${text.slice(0, 6000)}`);
        console.log('  ✓ PDF:', text.length, 'chars');
      }
    }

    // 2. YouTube
    if (req.body.youtubeUrl?.trim()) {
      const transcript = await fetchTranscript(req.body.youtubeUrl.trim());
      parts.push(`## نص الفيديو التعليمي:\n${transcript.slice(0, 6000)}`);
      console.log('  ✓ YouTube:', transcript.length, 'chars');
    }

    // 3. Exercises
    if (req.body.exercises?.trim()) {
      parts.push(`## التمارين:\n${req.body.exercises.trim()}`);
      console.log('  ✓ Exercises added');
    }

    if (parts.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'يرجى تقديم على الأقل مصدر واحد.'
      });
    }

    // Store everything in memory
    sessionContext = {
      knowledge:   parts.join('\n\n---\n\n'),
      chatHistory: [],
      isReady:     true
    };

    console.log('[/api/setup] session ready, knowledge size:', sessionContext.knowledge.length);

    res.json({
      success: true,
      message: 'تم تجهيز المعرفة بنجاح. يمكنك الآن طرح أسئلتك.',
      stats: {
        hasPdf:      !!req.file,
        hasVideo:    !!req.body.youtubeUrl?.trim(),
        hasExercise: !!req.body.exercises?.trim()
      }
    });

  } catch (err) {
    console.error('[/api/setup] ERROR:', err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
});

// =============================================================================
//  ENDPOINT 2 — /api/chat
//  Uses sessionContext to answer student questions.
// =============================================================================
app.post('/api/chat', async (req, res) => {
  const { message } = req.body;
  console.log('[/api/chat] message:', message?.slice(0, 50));

  if (!sessionContext.isReady) {
    return res.status(400).json({
      success: false,
      error: 'لم يتم إعداد المعرفة بعد. يرجى رفع المواد أولاً.'
    });
  }

  if (!message?.trim()) {
    return res.status(400).json({ success: false, error: 'الرسالة فارغة.' });
  }

  try {
    // Add user message to history
    sessionContext.chatHistory.push({ role: 'user', content: message.trim() });

    // Build system prompt with knowledge base
    const systemPrompt =
      `أنت أستاذ محاسبة خبير ومُعلِّم خاص للطالب.
لديك المعرفة التالية من مواد الطالب التعليمية:

${sessionContext.knowledge}

---

تعليمات:
- أجب على أسئلة الطالب بناءً على هذه المواد بصورة رئيسية.
- إذا سأل عن شيء غير موجود فيها، يمكنك إكمال المعلومة من معرفتك العامة.
- استخدم لغة بسيطة وواضحة.
- إذا حلّ تمريناً، اشرح خطوة بخطوة.
- أجب بنفس لغة سؤال الطالب.`;

    // Call Claude with full conversation history
    const response = await anthropic.messages.create({
      model:      MODEL,
      max_tokens: 1500,
      system:     systemPrompt,
      messages:   sessionContext.chatHistory
    });

    const reply = response.content[0].text;

    // Save assistant reply to history
    sessionContext.chatHistory.push({ role: 'assistant', content: reply });

    console.log('[/api/chat] reply length:', reply.length);
    res.json({ success: true, reply });

  } catch (err) {
    console.error('[/api/chat] ERROR:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// =============================================================================
//  Status endpoint (optional, for the frontend to know if setup is done)
// =============================================================================
app.get('/api/status', (_req, res) => {
  res.json({ isReady: sessionContext.isReady });
});

// =============================================================================
//  START
// =============================================================================
app.listen(PORT, () => {
  console.log(`\n✅  Server: http://localhost:${PORT}`);
  console.log(`✅  Model:  ${MODEL}\n`);
});
