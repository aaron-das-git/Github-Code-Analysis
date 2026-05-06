
import { GoogleGenAI, Type } from "@google/genai";
import type { ChatMessage, GeminiResponse, GroundingSource, AnalysisDepth } from '../types';

if (!process.env.API_KEY) {
    throw new Error("API_KEY environment variable is not set");
}

const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });

// Extract grounding sources from the response
const extractSources = (response: any): GroundingSource[] => {
    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks;
    if (!chunks) return [];
    
    return chunks
        .map((chunk: any) => ({
            title: chunk.web?.title || chunk.maps?.title || 'Source',
            uri: chunk.web?.uri || chunk.maps?.uri
        }))
        .filter((s: GroundingSource) => !!s.uri);
};

// Analyze patent claim and break it down into sections
export const analyzePatentClaim = async (claimText: string): Promise<GeminiResponse> => {
    try {
        const fullPrompt = `
You are a patent expert. Analyze this patent claim. 
Break it into "Scope", "Key Elements", and "Limitations".
Use Markdown. Avoid 4-space indentation for text blocks.

Patent Claim(s):
"""
${claimText}
"""
`;
        const response = await ai.models.generateContent({
            model: 'gemini-3.1-pro-preview',
            contents: fullPrompt,
            config: { temperature: 0.1 }
        });

        return {
            text: response.text || '',
            usage: response.usageMetadata
        };
    } catch (error) {
        throw error;
    }
};

// Fetch patent details by number using Google Search grounding
export const fetchPatentDetails = async (patentNumber: string): Promise<GeminiResponse> => {
  try {
    const prompt = `Perform an exhaustive search for patent ${patentNumber}. 
1. Identify the official Abstract and full Claims sections.
2. If the data is found, provide the full text of both.
3. If the data is not found or inaccessible, start your response with the exact word: "NOT_FOUND".
This is for critical legal research. Ensure high accuracy.`;

    const response = await ai.models.generateContent({
      model: 'gemini-3.1-pro-preview',
      contents: prompt,
      config: { 
          tools: [{googleSearch: {}}], 
          temperature: 0.0, // Low temp for factual retrieval
          thinkingConfig: { thinkingBudget: 32768 } // Give it full reasoning power to find the patent
      }
    });

    const text = response.text || '';
    if (text.startsWith('NOT_FOUND')) {
        throw new Error("Patent not found in registries");
    }

    return { 
        text, 
        usage: response.usageMetadata,
        groundingSources: extractSources(response)
    };
  } catch (error) { 
      console.error("Gemini Search Error:", error);
      throw error; 
  }
};

// Extract abstract and claims from a patent PDF file
export const extractTextFromPDF = async (base64Data: string): Promise<GeminiResponse> => {
  try {
    const response = await ai.models.generateContent({
      model: 'gemini-3.1-pro-preview',
      contents: {
        parts: [
            { inlineData: { mimeType: 'application/pdf', data: base64Data } },
            { text: "Extract the full Abstract and all Claims from this patent PDF. Structure them clearly." }
        ]
      },
      config: { temperature: 0.1 }
    });
    return { text: response.text || '', usage: response.usageMetadata };
  } catch (error) { 
    console.error("PDF extraction error:", error);
    throw error; 
  }
};

// Generate a GitHub repository search query based on the patent summary
export const generateRepoSearchQuery = async (patentSummary: string): Promise<string> => {
    try {
        const prompt = `Based on this patent summary, suggest a list of 2-3 technical keywords that would best find related source code.
Order them from most descriptive to most general. Return ONLY the keywords separated by spaces.

Summary: ${patentSummary}`;
        const response = await ai.models.generateContent({
            model: 'gemini-3.1-pro-preview',
            contents: prompt,
            config: { temperature: 0.3 }
        });
        return response.text?.trim() || "code";
    } catch {
        return "code";
    }
};

// Identify relevant files from the repository to help answer a specific question
export const identifyRelevantFiles = async (
  question: string,
  filePaths: string[],
  patentSummary: string,
  maxFilesToIdentify: number,
  history: ChatMessage[] = []
): Promise<{ files: string[]; usage?: any }> => {
    const historyText = history.slice(-5).map(m => `${m.role}: ${m.content}`).join('\n');
    const prompt = `
Context Identification Task.
Question: ${question}
Recent History: ${historyText}
Patent Summary: ${patentSummary}

Identify up to ${maxFilesToIdentify} most relevant files from the repository to help answer the question.
Return JSON with key "files".

Files available:
${filePaths.join('\n')}
`;
    const response = await ai.models.generateContent({
      model: 'gemini-3.1-pro-preview',
      contents: prompt,
      config: {
        temperature: 0.0,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: { files: { type: Type.ARRAY, items: { type: Type.STRING } } }
        }
      }
    });
    const responseText = response.text || '{}';
    const files = JSON.parse(responseText).files || [];
    return { files: files.filter((f: string) => filePaths.includes(f)), usage: response.usageMetadata };
};

// Perform complex analysis of code files in the context of the patent
export const analyzeCodeWithGemini = async (
  question: string,
  fileContents: { path: string; content: string }[],
  patentSummary: string,
  chatHistory: ChatMessage[],
  depth: AnalysisDepth = 'balanced'
): Promise<GeminiResponse> => {
  const historyText = chatHistory.slice(-8).map(m => `${m.role.toUpperCase()}: ${m.content}`).join('\n---\n');
  const fileContentString = fileContents.map(file => `FILE: ${file.path}\n\`\`\`\n${file.content}\n\`\`\``).join('\n\n');

  // Map depth to model and thinking budget
  let model = 'gemini-3.1-pro-preview';
  let thinkingBudget = 8000;

  if (depth === 'quick') {
      model = 'gemini-3.1-pro-preview';
      thinkingBudget = 0;
  } else if (depth === 'thorough') {
      model = 'gemini-3.1-pro-preview';
      thinkingBudget = 32768; // Max budget for Pro
  }

  const fullPrompt = `
You are a World-Class Software Engineer and Patent Expert. 
Maintain a logical thread with the previous conversation.

CURRENT TASK: ${question}

WORKSPACE STATUS:
- Patent Context: ${patentSummary ? 'LOADED' : 'NONE'}
- Files in Context: ${fileContents.map(f => f.path).join(', ')}

CONVERSATION HISTORY:
${historyText}

CODE CONTENTS:
${fileContentString}

PATENT SUMMARY:
${patentSummary}

INSTRUCTIONS:
1. Answer the question thoroughly based on the code.
2. If the patent is relevant to the question, bridge the legal concepts to the technical implementation.
3. CRITICAL: If you need information from files that ARE NOT in the workspace above, list them at the end of your response using the tag: [NEED_CONTEXT: path/to/file].
4. If a file in the workspace is definitely NOT useful for this thread, suggest removing it.
`;

  const response = await ai.models.generateContent({
      model,
      contents: fullPrompt,
      config: {
          temperature: 0.2,
          thinkingConfig: thinkingBudget > 0 ? { thinkingBudget } : undefined
      }
  });

  const text = response.text || '';
  const suggestedFiles = Array.from(text.matchAll(/\[NEED_CONTEXT: (.*?)\]/g)).map(m => m[1].trim());

  return {
      text,
      usage: response.usageMetadata,
      suggestedFiles
  };
};

// Suggest follow-up questions for the current session
export const generateSuggestedQuestions = async (chatHistory: ChatMessage[]): Promise<string[]> => {
  try {
    const prompt = `Suggest 3 follow-up questions for this session. JSON format with key "questions". \n\nHistory: ${chatHistory.slice(-3).map(m => m.content).join('\n')}`;
    const response = await ai.models.generateContent({
      model: 'gemini-3.1-pro-preview',
      contents: prompt,
      config: {
        temperature: 0.5,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: { questions: { type: Type.ARRAY, items: { type: Type.STRING } } }
        }
      }
    });
    const responseText = response.text || '{}';
    return JSON.parse(responseText).questions || [];
  } catch { return []; }
};
