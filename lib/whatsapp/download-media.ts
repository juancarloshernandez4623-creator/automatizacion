import { GRAPH_API_BASE } from "@/lib/whatsapp/constants";

/**
 * Descarga un archivo multimedia recibido por WhatsApp Cloud API (ej. una
 * nota de voz). Meta manda solo un `media id`: primero se pide la URL
 * temporal del archivo y luego se descarga con el mismo access token.
 * https://developers.facebook.com/docs/whatsapp/cloud-api/reference/media
 */
export async function downloadWhatsAppMedia({
  mediaId,
  accessToken,
}: {
  mediaId: string;
  accessToken: string;
}): Promise<{ data: ArrayBuffer; mimeType: string } | null> {
  const headers = { Authorization: `Bearer ${accessToken}` };

  const metaRes = await fetch(`${GRAPH_API_BASE}/${mediaId}`, { headers });
  if (!metaRes.ok) return null;
  const meta = (await metaRes.json()) as { url?: string; mime_type?: string };
  if (!meta.url) return null;

  const fileRes = await fetch(meta.url, { headers });
  if (!fileRes.ok) return null;

  return {
    data: await fileRes.arrayBuffer(),
    mimeType: meta.mime_type ?? fileRes.headers.get("content-type") ?? "audio/ogg",
  };
}
