export const maxDuration = 60;
import { NextResponse } from 'next/server';
import { GoogleGenerativeAI, type GenerationConfig } from '@google/generative-ai';
import { createClient } from '@/utils/server';

interface TranscriptMessage {
  role?: string;
  content?: string;
}

type FastGenerationConfig = GenerationConfig & {
  thinkingConfig?: { thinkingBudget: number };
};

function getEmotionLabel(payload: unknown): string {
  let candidates: unknown[];

  if (Array.isArray(payload)) {
    candidates = Array.isArray(payload[0]) ? payload[0] : payload;
  } else if (payload && typeof payload === 'object' && 'predictions' in payload) {
    const predictions = payload.predictions;
    candidates = Array.isArray(predictions) ? predictions : [predictions];
  } else {
    candidates = [payload];
  }

  const first = candidates[0];
  if (typeof first === 'string' && first.trim()) return first.trim();

  if (first && typeof first === 'object') {
    const prediction = first as Record<string, unknown>;
    const label = prediction.label ?? prediction.emotion;
    if (typeof label === 'string' && label.trim()) return label.trim();
  }

  throw new Error('Emotion API returned no usable label');
}

// Initialize AI Clients
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');

export async function POST(req: Request) {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized. Please log in." }, { status: 401 });
    }

    const body = await req.json();
    const latestText = typeof body.text === 'string' ? body.text : '';
    const transcript: TranscriptMessage[] = Array.isArray(body.transcript) ? body.transcript : [];

    // Format recent prior messages without duplicating the latest user message
    const recentTranscript = transcript.slice(-12);
    const lastTurn = recentTranscript[recentTranscript.length - 1];
    const priorTranscript =
      lastTurn?.role === 'user' && lastTurn?.content === latestText
        ? recentTranscript.slice(0, -1)
        : recentTranscript;

    const historyContext = priorTranscript
      .map((msg) => `${msg.role === 'user' ? 'User' : 'Echo'}: ${msg.content ?? ''}`)
      .join('\n');

    // ---------------------------------------------------------
    // STEP 1: PREPARE THE PROMPTS AND PROMISES
    // ---------------------------------------------------------

    // A. Call your Render FastAPI server for emotion classification
    const emotionInput = typeof latestText === 'string' ? latestText.trim().slice(0, 3000) : '';
    const emotionApiUrl = process.env.EMOTION_API_URL?.trim();

    const emotionPredictionPromise = (async () => {
      if (!emotionApiUrl) throw new Error('EMOTION_API_URL is not configured');
      if (!emotionInput) throw new Error('No text was provided for emotion classification');

      const predictUrl = emotionApiUrl.endsWith('/predict')
        ? emotionApiUrl
        : new URL('predict', emotionApiUrl.endsWith('/') ? emotionApiUrl : `${emotionApiUrl}/`).toString();

      const res = await fetch(predictUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.EMOTION_API_SECRET || '',
        },
        body: JSON.stringify({ inputs: emotionInput }),
        signal: AbortSignal.timeout(45000),
      });

      if (!res.ok) throw new Error(`Render API status: ${res.status}`);
      const data: unknown = await res.json();
      return getEmotionLabel(data);
    })();

    // B. Build Echo's system instruction and conversation prompt
    const systemInstruction = `
You are Echo, a calm, warm, and genuine journaling companion—like a thoughtful close friend who listens well, not a formal therapist or life coach.

How to respond:
- Write 2 to 4 natural sentences in plain text only. Never use asterisks (*), bold, italics, markdown formatting, bullet points, or stage directions like *smiles* or *Love*.
- Respond directly to what the user just shared. Avoid repetitive AI filler like "I hear you", "It's completely valid", or "Thank you for sharing" on every turn.
- Don't interrogate or force a question into every reply. Ask at most ONE gentle, natural follow-up question—and if they're just venting or winding down, simply reflect warmly without asking anything.
- Closure: Only wrap up without questions if the user is clearly signing off right now (e.g. "bye", "goodnight", "talk tomorrow", "heading to bed now"). Talking about sleep plans or tiredness (e.g. "I plan to sleep early today", "I'm exhausted") is NOT a sign-off—keep chatting normally.
- Never repeat a question you already asked earlier in the conversation.
`.trim();

    const userPrompt = historyContext
      ? `Conversation so far:\n${historyContext}\n\nUser's latest message: ${latestText}`
      : `User's latest message: ${latestText}`;

    // C. Create the Gemini Promise (Fast non-thinking chat config + Fallback)
    const fastGenerationConfig: FastGenerationConfig = {
      maxOutputTokens: 250,
      thinkingConfig: { thinkingBudget: 0 },
    };

    const geminiPromise = async () => {
      try {
        const primaryModel = genAI.getGenerativeModel(
          {
            model: "gemini-2.5-flash",
            systemInstruction,
            generationConfig: fastGenerationConfig,
          },
          { timeout: 8000 }
        );
        const result = await primaryModel.generateContent(userPrompt);
        return result.response.text();
      } catch (primaryError: unknown) {
        const msg = primaryError instanceof Error ? primaryError.message : String(primaryError);
        console.warn("Primary Gemini model failed, attempting fallback:", msg);
        const fallbackModel = genAI.getGenerativeModel(
          {
            model: "gemini-3.5-flash",
            systemInstruction,
            generationConfig: fastGenerationConfig,
          },
          { timeout: 10000 }
        );
        const fallbackResult = await fallbackModel.generateContent(userPrompt);
        return fallbackResult.response.text();
      }
    };

    // ---------------------------------------------------------
    // STEP 2: RUN BOTH CONCURRENTLY (The Speed Boost)
    // ---------------------------------------------------------
    let primaryEmotion: string | null;
    let aiNarrative: string;
    try {
      // 1. Wrap the emotion classifier promise with a timer
      const timedEmotionPromise = (async () => {
        console.time("⏱️ Emotion classifier time");
        const res = await emotionPredictionPromise;
        console.timeEnd("⏱️ Emotion classifier time");
        return res;
      })().catch((emotionError: unknown) => {
        console.error('Emotion classification failed:', emotionError);
        return null;
      });

      // 2. Wrap the Gemini Promise with a timer
      const timedGeminiPromise = (async () => {
        console.time("🧠 Gemini Time");
        const res = await geminiPromise();
        console.timeEnd("🧠 Gemini Time");
        return res;
      })();

      // 3. Run them both!
      [primaryEmotion, aiNarrative] = await Promise.all([timedEmotionPromise, timedGeminiPromise]);
    } catch (error) {
      console.error("Gemini failed entirely:", error);
      return NextResponse.json({
        error: "Echo is currently overwhelmed by high demand. Please take a deep breath and try sending that again in a moment."
      }, { status: 503 });
    }

    // ---------------------------------------------------------
    // STEP 3: RETURN THE DATA TO THE FRONTEND
    // ---------------------------------------------------------
    return NextResponse.json({
      success: true,
      entry: {
        narrative: aiNarrative,
        emotions: primaryEmotion ? [primaryEmotion] : [],
        emotionStatus: primaryEmotion ? 'available' : 'unavailable'
      }
    });

  } catch (error: unknown) {
    console.error("API Route Error:", error);
    const message = error instanceof Error ? error.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
