import { NextResponse } from "next/server";
import { GoogleGenerativeAI, SchemaType, Schema } from "@google/generative-ai";
import { createClient } from '@/utils/server'; 

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "");

export async function POST(req: Request) {
  try {
    // 1. AUTH & DB SETUP
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
    }

    const body = await req.json();
    const { transcript, primaryEmotions, backgroundEmotions } = body;

    if (!transcript || !Array.isArray(transcript)) {
      return NextResponse.json({ error: "Invalid transcript." }, { status: 400 });
    }

    const formattedHistory = transcript
      .map((msg: { role?: string; content?: string }) => `${msg.role === "user" ? "User" : "Echo"}: ${msg.content ?? ""}`)
      .join("\n");

    // 2. FETCH USER PREFERENCES FOR THE FINAL JOURNAL
    const { data: settings } = await supabase
      .from('user_settings')
      .select('narrative_style, response_length')
      .eq('user_id', user.id)
      .single();

    const style = settings?.narrative_style || 'Analytical';
    const length = settings?.response_length || 'Moderate';

    let stylePrompt = "";
    if (style === "Poetic") {
      stylePrompt = "Write the narrative using rich imagery, gentle metaphors, and a warm, poetic, reflective tone.";
    } else if (style === "Bulleted") {
      stylePrompt = "Write the narrative as clean, readable bullet points capturing the main thoughts and emotional moments.";
    } else {
      stylePrompt = "Write the narrative clearly and thoughtfully, tracing emotional triggers, behavioral patterns, and cognitive shifts.";
    }

    let lengthPrompt = "";
    if (length === "Concise") {
      lengthPrompt = "Write between 60 and 80 words (about 3-4 sentences, or 3-4 short bullets if bulleted). Keep it crisp and focused on the core takeaway.";
    } else if (length === "Detailed") {
      lengthPrompt = "Write between 220 and 280 words (2-3 well-paced paragraphs, or 5-7 richer bullets if bulleted). Unpack what happened, why it mattered emotionally, and any shifts in perspective.";
    } else {
      lengthPrompt = "Write between 120 and 150 words (1-2 short paragraphs, or 4-5 clear bullets if bulleted). Keep it balanced with context, emotion, and reflection.";
    }

    // 3. DEFINE THE STRICT JSON SCHEMA (NEW: Added themes!)
    const responseSchema: Schema = {
      type: SchemaType.OBJECT,
      properties: {
        narrative: {
          type: SchemaType.STRING,
          description: "A cohesive journal entry written from the first-person perspective of the User.",
        },
        actions: {
          type: SchemaType.ARRAY,
          description: "3 practical, actionable steps the user can take.",
          items: {
            type: SchemaType.OBJECT,
            properties: {
              id: { type: SchemaType.INTEGER },
              title: { type: SchemaType.STRING },
              desc: { type: SchemaType.STRING },
              completed: { type: SchemaType.BOOLEAN },
            },
            required: ["id", "title", "desc", "completed"],
          },
        },
        themes: {
          type: SchemaType.ARRAY,
          description: "Exactly 3 conceptual hashtags representing the main topics discussed (e.g., #CareerStress, #Milestone). Avoid generic words like #Today.",
          items: {
            type: SchemaType.STRING,
          },
        },
      },
      required: ["narrative", "actions", "themes"], // <-- Don't forget to require it here!
    };

    // 4. THE UPGRADED PROMPT (NEW: Added theme instructions!)
    const prompt = `
    You are an expert AI journaling assistant. 
    Review the following chat transcript and the verified emotions for this session.

    Verified Emotions:
    - Primary (Dominant): ${primaryEmotions || "None specified"}
    - Background (Subtle): ${backgroundEmotions || "None specified"}
    
    Personality Rules for Narrative: ${stylePrompt}
    Length Constraint for Narrative: ${lengthPrompt}

    Chat Transcript:
    ${formattedHistory}

    Tasks:
    1. Synthesize a first-person reflective journal entry following the Personality and Length rules perfectly. 
    2. Extract 3 actionable steps.
    3. Extract exactly 3 conceptual hashtags representing the core emotional or structural focus of the entry (e.g., #CareerStress, #Rest, #AnxietyManagement). Do NOT use generic filler words like #Today, #Need, or #Yeah.
    `;

    // 5. GENERATE WITH AUTOMATIC FALLBACK
    let jsonResult;

    try {
      const primaryModel = genAI.getGenerativeModel({ 
        model: "gemini-2.5-flash",
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: responseSchema,
        }
      });
      const result = await primaryModel.generateContent(prompt);
      jsonResult = JSON.parse(result.response.text());

    } catch (primaryError: unknown) {
      const msg = primaryError instanceof Error ? primaryError.message : String(primaryError);
      console.warn("Primary generation failed, attempting fallback:", msg);
      
      try {
        const fallbackModel = genAI.getGenerativeModel({ 
          model: "gemini-3.5-flash", 
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: responseSchema,
          }
        });
        const fallbackResult = await fallbackModel.generateContent(prompt);
        jsonResult = JSON.parse(fallbackResult.response.text());

      } catch (fallbackError: unknown) {
        console.error("Fallback generation failed:", fallbackError);
        return NextResponse.json(
          { error: "Echo is overwhelmed right now. Please try generating again in a moment." },
          { status: 503 }
        );
      }
    }

    return NextResponse.json(jsonResult);

  } catch (error) {
    console.error("AI Generation Error:", error);
    return NextResponse.json(
      { error: "Failed to generate narrative and actions." },
      { status: 500 }
    );
  }
}