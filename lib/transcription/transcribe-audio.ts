/**
 * Transcribe una nota de voz a texto con la API de OpenAI, para que el
 * agente (que solo entiende texto) pueda responder a pacientes que mandan
 * audios en vez de escribir.
 *
 * Devuelve `null` si no hay OPENAI_API_KEY configurada o si la
 * transcripcion falla: el webhook guarda entonces un aviso y el agente le
 * pide amablemente al paciente que lo escriba.
 */
const TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";

function extensionFor(mimeType: string): string {
  if (mimeType.includes("ogg") || mimeType.includes("opus")) return "ogg";
  if (mimeType.includes("mpeg") || mimeType.includes("mp3")) return "mp3";
  if (mimeType.includes("mp4") || mimeType.includes("m4a") || mimeType.includes("aac")) return "m4a";
  if (mimeType.includes("amr")) return "amr";
  if (mimeType.includes("wav")) return "wav";
  return "ogg";
}

export async function transcribeAudio({
  data,
  mimeType,
}: {
  data: ArrayBuffer;
  mimeType: string;
}): Promise<string | null> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return null;

  const cleanMime = (mimeType.split(";")[0] ?? mimeType).trim();
  const form = new FormData();
  form.append("model", TRANSCRIPTION_MODEL);
  form.append("language", "es");
  form.append("file", new Blob([data], { type: cleanMime }), `audio.${extensionFor(cleanMime)}`);

  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  if (!res.ok) return null;

  const json = (await res.json()) as { text?: string };
  const text = json.text?.trim();
  return text ? text : null;
}
