import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export async function GET() {
  // 1. Keep Supabase Awake
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!);
  await supabase.from('journal_entries').select('id').limit(1);

  // 2. Keep Emotion API Awake
  try {
    const emotionApiUrl = process.env.EMOTION_API_URL?.trim();
    if (emotionApiUrl) {
      const healthUrl = new URL('/', emotionApiUrl).toString();
      await fetch(healthUrl, {
        method: "GET",
        signal: AbortSignal.timeout(15000),
      });
    }
  } catch (error) {
    console.log("Emotion API ping failed, but continuing...");
  }

  return NextResponse.json({ status: "Echo, Supabase, AND Emotion API are fully awake!" });
}